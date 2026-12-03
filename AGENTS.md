rules: /Users/artyomantoshkin/server/know/entries/rules.md

Project knowledge lives in the seer knowledge base (migrated from harness
files 2026-12-03): call MCP `seer_search` BEFORE work (goals tagged
`src:feat`), distill decisions/fixes via MCP `seer_save` after. Stub pointer:
harness/INDEX.md. Feature contracts remain in back/spec/ (SDD).

CRITICAL local rules: never edit a published features/<f>/v<n>/ dir (new
behavior = new version); deploy order — feat deploys FIRST when consumers
load features at boot.

seer MCP transport errors (ENOTFOUND/EAI_AGAIN/timeout) are transient
*.twc1.net DNS flakiness — retry up to 3x before concluding anything.
