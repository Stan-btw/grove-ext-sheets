# Sheets feature

Sheets is the first renderer feature moved to a feature-oriented layout:

- `views/` — full-screen Sheets application.
- `components/` — feature-specific grid and toolbar.
- `model/` — workbook state, formulas, CSV, and shared types.
- `tests/` — feature tests, run by the root Vitest configuration.

The extension manifest remains in repository-root `extensions/sheets/` for now because manifest discovery is still rooted there. Unifying that legacy extension layout is a separate migration step.
