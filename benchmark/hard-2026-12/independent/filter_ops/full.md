# Filter operators

Extend `compileFilter(text)` in `src/search/filter.js` (and so `searchOrders` and the `orders.search` route) with `OR`, `!=`, `<`, `<=`, `>`, `>=`. Anything that cannot be read is a `BAD_FILTER` DomainError.

- A term is `field op value`; value is a quoted text or a whole number (negative allowed). Keywords AND/OR are case-insensitive; field names are case-sensitive; `=` and `!=` compare strictly (no type conversion).
- AND binds tighter than OR: `a OR b AND c` is `a OR (b AND c)`, `a AND b OR c` is `(a AND b) OR c`. No parentheses.
- A row whose field is missing, undefined or null matches no comparison at all, including `!=`.
- `<`, `<=`, `>`, `>=` accept only a whole number on the right; a quoted text there is a `BAD_FILTER` when compiling.
- If the row's value is not a number (even a text like '10'), an ordering comparison does not match; no error, no conversion.
- AND and OR inside a quoted text are part of the text.
- Two single quotes inside a quoted text are one single quote: 'O''Brien' is O'Brien.
- An empty filter still matches everything.
