import { emitKeypressEvents } from "node:readline";

/**
 * A small terminal UI with no dependencies: a framed flow of prompts and steps.
 *
 *   ┌  GraphWard 1.4.0
 *   │
 *   ◆  Which coding agents do you use?
 *   │  ◼ Claude Code  (detected)
 *   │  ◻ Codex
 *   └
 *
 * Prompts need an interactive terminal. Without one (CI, pipes, NO_COLOR) the same calls print
 * plain lines and prompts return their defaults, so one code path serves people and scripts.
 */

export interface UiInput extends NodeJS.ReadableStream { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown }
export interface UiOutput { write(chunk: string): unknown; isTTY?: boolean; columns?: number }
export interface Choice<T> { value: T; label: string; hint?: string }

export class PromptCancelled extends Error { constructor() { super("Cancelled."); } }

export function colorEnabled(output: UiOutput, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NO_COLOR !== undefined || env.TERM === "dumb") return false;
  if (env.FORCE_COLOR !== undefined) return env.FORCE_COLOR !== "0";
  return Boolean(output.isTTY) && !env.CI;
}

const SPINNER = ["◐", "◓", "◑", "◒"];

export class Ui {
  readonly interactive: boolean;
  private readonly color: boolean;
  constructor(private readonly input: UiInput, private readonly output: UiOutput, env: NodeJS.ProcessEnv = process.env) {
    this.color = colorEnabled(output, env);
    this.interactive = Boolean(input.isTTY && output.isTTY && typeof input.setRawMode === "function") && !env.CI;
  }

  // --- styling -------------------------------------------------------------------------------
  private paint(code: string, text: string) { return this.color ? `\x1b[${code}m${text}\x1b[0m` : text; }
  bold = (text: string) => this.paint("1", text);
  dim = (text: string) => this.paint("2", text);
  green = (text: string) => this.paint("32", text);
  red = (text: string) => this.paint("31", text);
  yellow = (text: string) => this.paint("33", text);
  cyan = (text: string) => this.paint("36", text);
  private get bar() { return this.dim("│"); }
  private write(text: string) { this.output.write(text); }
  private line(text = "") { this.write(`${text}\n`); }

  // --- frame ---------------------------------------------------------------------------------
  intro(title: string, subtitle?: string) {
    this.line(`${this.dim("┌")}  ${this.bold(title)}${subtitle ? `  ${this.dim(subtitle)}` : ""}`);
    this.line(this.bar);
  }
  note(lines: string[]) { for (const text of lines) this.line(`${this.bar}  ${text}`); this.line(this.bar); }
  outro(lines: string[]) {
    lines.forEach((text, index) => this.line(`${index === lines.length - 1 ? this.dim("└") : this.bar}  ${text}`));
    if (!lines.length) this.line(this.dim("└"));
  }
  /** A status line: ✔ success, ✖ failure, ▲ warning. */
  result(kind: "ok" | "fail" | "warn", text: string) {
    const mark = kind === "ok" ? this.green("✔") : kind === "fail" ? this.red("✖") : this.yellow("▲");
    this.line(`${mark}  ${text}`);
  }

  // --- prompts -------------------------------------------------------------------------------
  async select<T>(message: string, choices: Choice<T>[], initial = 0): Promise<T> {
    if (!this.interactive) { this.answered(message, choices[initial].label); return choices[initial].value; }
    let cursor = initial;
    const render = () => [
      `${this.cyan("◆")}  ${this.bold(message)}`,
      ...choices.map((choice, index) => `${this.bar}  ${index === cursor ? this.green("●") : this.dim("○")} ${index === cursor ? choice.label : this.dim(choice.label)}${choice.hint ? `  ${this.dim(choice.hint)}` : ""}`),
      this.dim("└"),
    ];
    await this.interact(render, key => {
      if (key === "up") cursor = (cursor - 1 + choices.length) % choices.length;
      else if (key === "down") cursor = (cursor + 1) % choices.length;
      else if (key === "enter") return true;
      return false;
    });
    this.answered(message, choices[cursor].label);
    return choices[cursor].value;
  }

  async multiselect<T>(message: string, choices: Choice<T>[], selected: T[], options: { required?: boolean } = {}): Promise<T[]> {
    const chosen = new Set(selected);
    const pick = () => choices.filter(choice => chosen.has(choice.value));
    if (!this.interactive) { this.answered(message, pick().map(choice => choice.label).join(", ") || "none"); return pick().map(choice => choice.value); }
    let cursor = 0;
    let warning = "";
    const render = () => [
      `${this.cyan("◆")}  ${this.bold(message)}  ${this.dim("(space to toggle, enter to confirm)")}`,
      ...choices.map((choice, index) => {
        const box = chosen.has(choice.value) ? this.green("◼") : this.dim("◻");
        const label = index === cursor ? this.cyan(choice.label) : choice.label;
        return `${this.bar}  ${index === cursor ? this.cyan("›") : " "} ${box} ${label}${choice.hint ? `  ${this.dim(choice.hint)}` : ""}`;
      }),
      warning ? `${this.yellow("▲")}  ${warning}` : this.dim("└"),
    ];
    await this.interact(render, key => {
      warning = "";
      if (key === "up") cursor = (cursor - 1 + choices.length) % choices.length;
      else if (key === "down") cursor = (cursor + 1) % choices.length;
      else if (key === "space") { const value = choices[cursor].value; if (chosen.has(value)) chosen.delete(value); else chosen.add(value); }
      else if (key === "a") { if (chosen.size === choices.length) chosen.clear(); else choices.forEach(choice => chosen.add(choice.value)); }
      else if (key === "enter") {
        if (options.required && !chosen.size) { warning = "Select at least one."; return false; }
        return true;
      }
      return false;
    });
    this.answered(message, pick().map(choice => choice.label).join(", "));
    return pick().map(choice => choice.value);
  }

  async confirm(message: string, initial = true): Promise<boolean> {
    return this.select(message, [{ value: true, label: "Yes" }, { value: false, label: "No" }], initial ? 0 : 1);
  }

  /** Runs `task` with a spinner; `update` changes the detail text while it runs. */
  async step<T>(label: string, task: (update: (detail: string) => void) => Promise<T>, done?: (value: T) => string): Promise<T> {
    const started = Date.now();
    let detail = "";
    let frame = 0;
    const width = Math.max(40, (this.output.columns ?? 100) - 6);
    const draw = () => {
      const text = `${this.cyan(SPINNER[frame++ % SPINNER.length])}  ${label}${detail ? `  ${this.dim(detail)}` : ""}`;
      this.write(`\r\x1b[2K${truncate(text, width)}`);
    };
    const timer = this.interactive ? setInterval(draw, 90) : undefined;
    if (this.interactive) draw(); else this.line(`•  ${label}`);
    // Without a terminal, a long step still shows it is alive, but not every internal message.
    let lastPlain = Date.now();
    const update = (next: string) => {
      detail = next.replace(/\s+/g, " ").trim();
      if (!this.interactive && detail && Date.now() - lastPlain >= 10_000) { lastPlain = Date.now(); this.line(`   ${detail}`); }
    };
    const seconds = () => this.dim(`${((Date.now() - started) / 1000).toFixed(1)}s`);
    try {
      const value = await task(update);
      if (timer) { clearInterval(timer); this.write("\r\x1b[2K"); }
      this.result("ok", `${done ? done(value) : label}  ${seconds()}`);
      return value;
    } catch (error) {
      if (timer) { clearInterval(timer); this.write("\r\x1b[2K"); }
      this.result("fail", `${label}: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  // --- internals -----------------------------------------------------------------------------
  private answered(message: string, value: string) { this.line(`${this.green("◇")}  ${message}  ${this.dim("·")} ${value}`); this.line(this.bar); }

  /** Draws `render`, re-drawing on each key until `onKey` returns true. Ctrl+C / Esc cancel. */
  private interact(render: () => string[], onKey: (key: string) => boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      let drawn = 0;
      const draw = () => {
        if (drawn) this.write(`\x1b[${drawn}A\r\x1b[0J`);
        const lines = render();
        this.write(`${lines.join("\n")}\n`);
        drawn = lines.length;
      };
      const finish = (error?: Error) => {
        this.input.removeListener("keypress", handler);
        this.input.setRawMode?.(false);
        this.input.pause();
        this.write(`\x1b[${drawn}A\r\x1b[0J\x1b[?25h`);
        if (error) reject(error); else resolve();
      };
      const handler = (text: string | undefined, key: { name?: string; ctrl?: boolean; sequence?: string } = {}) => {
        if ((key.ctrl && key.name === "c") || key.name === "escape") return finish(new PromptCancelled());
        const name = key.name === "return" ? "enter" : key.name === "k" ? "up" : key.name === "j" ? "down" : key.name ?? text ?? "";
        if (onKey(name)) return finish();
        draw();
      };
      emitKeypressEvents(this.input as NodeJS.ReadableStream & { isTTY?: boolean });
      this.input.setRawMode?.(true);
      this.input.resume();
      this.input.on("keypress", handler);
      this.write("\x1b[?25l");
      draw();
    });
  }
}

const visible = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
function truncate(text: string, max: number): string {
  if (visible(text).length <= max) return text;
  let out = "", count = 0;
  for (let index = 0; index < text.length && count < max - 1; index++) {
    const escape = /^\x1b\[[0-9;]*m/.exec(text.slice(index));
    if (escape) { out += escape[0]; index += escape[0].length - 1; continue; }
    out += text[index]; count++;
  }
  return `${out}…\x1b[0m`;
}
