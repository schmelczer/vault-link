# Code style

Use one blank line to separate distinct logical blocks in all hand-written
code, including tests and scripts. Apply this when writing or editing code
and check the spacing before finishing.

- Separate imports from declarations and give each function or method its own
  block.
- Inside a function, start a new block when the purpose changes. For example,
  separate input validation, the main operation, and cleanup.
- In tests, separate setup, the action under test, and assertions when they
  form distinct steps.
- Keep closely related statements together. Keep comments, attributes, and
  decorators attached to the code they describe.
- Preserve whitespace inside literals and other whitespace-sensitive content.
  Leave generated files to their generators.

In `frontend/*`, put exported top-level functions before non-exported
helpers. This includes functions assigned to variables and functions exported
through a separate export list.
