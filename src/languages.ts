/**
 * What GraphWard can do for a project, by language. Setup and `graphward status` say it, so that
 * "All good" never stands above a project whose code is only searched.
 */
import path from "node:path";
import { ProjectFilePolicy, collectProjectFiles } from "./project-files/index.js";

/**
 * full: callers, import links, and the affected tests at the end of a turn. links: import links, tests
 * only with `graphward verify`. search: files found by search only.
 */
export type LanguageSupport = "full" | "links" | "search";

const LANGUAGES: Array<[name: string, support: LanguageSupport, extensions: string[]]> = [
  ["TypeScript", "full", [".ts", ".tsx", ".mts", ".cts"]],
  ["JavaScript", "full", [".js", ".jsx", ".mjs", ".cjs"]],
  ["Python", "full", [".py"]],
  ["Go", "links", [".go"]],
  ["Rust", "links", [".rs"]],
  ["Ruby", "links", [".rb"]],
  ["Java", "search", [".java"]],
  ["Kotlin", "search", [".kt"]],
  ["C#", "search", [".cs"]],
  ["PHP", "search", [".php"]],
  ["C/C++", "search", [".c", ".h", ".cc", ".cpp", ".hpp"]],
  ["Swift", "search", [".swift"]],
  ["Scala", "search", [".scala"]],
  ["Vue", "search", [".vue"]],
  ["Svelte", "search", [".svelte"]],
];
const BY_EXTENSION = new Map(LANGUAGES.flatMap(([name, support, extensions]) => extensions.map(extension => [extension, { name, support }] as const)));

/** Extensions of every language GraphWard searches. */
export const LANGUAGE_EXTENSIONS: readonly string[] = [...BY_EXTENSION.keys()];
export const languageOf = (file: string) => BY_EXTENSION.get(path.extname(file).toLowerCase());

export interface ProjectLanguage { name: string; support: LanguageSupport; files: number }

/** The project's languages, most files first. */
export async function projectLanguages(root: string): Promise<ProjectLanguage[]> {
  const found = new Map<string, ProjectLanguage>();
  for (const file of await collectProjectFiles(await ProjectFilePolicy.load(root), { accept: relative => !!languageOf(relative) })) {
    const { name, support } = languageOf(file)!;
    const entry = found.get(name) ?? { name, support, files: 0 };
    entry.files++;
    found.set(name, entry);
  }
  return [...found.values()].sort((a, b) => b.files - a.files);
}

const MISSING: Record<Exclude<LanguageSupport, "full">, string> = {
  links: "found by search and import links. Callers are not listed, and no tests run at the end of a turn; `graphward verify` runs them all",
  search: "found by search only. No callers or import links, and no tests run at the end of a turn",
};

/** One line per kind of limited support; empty for a project in fully supported languages. */
export function languageLimits(languages: ProjectLanguage[]): string[] {
  return (["links", "search"] as const).flatMap(support => {
    const names = languages.filter(language => language.support === support).map(language => `${language.name} (${language.files} file${language.files === 1 ? "" : "s"})`);
    return names.length ? [`${names.join(", ")}: ${MISSING[support]}`] : [];
  });
}

/** The languages with limited support when they are most of the project's code. */
export function mostlyLimited(languages: ProjectLanguage[]): string[] {
  const limited = languages.filter(language => language.support !== "full");
  const count = (list: ProjectLanguage[]) => list.reduce((sum, language) => sum + language.files, 0);
  return count(limited) * 2 > count(languages) ? limited.map(language => language.name) : [];
}
