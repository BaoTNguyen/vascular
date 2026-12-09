# Capillaries Offline Skill Library

All skills in this directory are version-controlled locally and mounted read-only
into Vascular worker sandboxes by `plexus/src/capillaries.ts` (`equip()` +
`materializeKitDir()`), mapped automatically to:

- `.agents/skills/<name>/` for `agy`
- `.claude/skills/<name>/` for `claude-code`
- `.codex/skills/<name>/` for `codex`

Every byte is included in the deterministic `kit.lock_hash`, so no online
`npx skills add` install is needed at runtime.

## How to Copy-Paste a New Skill Offline

1. Create a lowercase, hyphenated folder under `capillaries/skills/`:
   ```text
   capillaries/skills/<skill-name>/
   ├── SKILL.md            # Required: YAML frontmatter + markdown instructions
   ├── references/         # Optional: supporting markdown docs linked from SKILL.md
   └── scripts/            # Optional: helper scripts (`.sh` files are chmod +x on materialize)
   ```
2. Ensure `SKILL.md` starts with valid YAML frontmatter:
   ```markdown
   ---
   name: my-skill-name
   description: "Short third-person summary of what it does and when to trigger it."
   ---

   # My Skill Name
   ...
   ```
3. Run `node --experimental-strip-types --no-warnings --test plexus/test/capillaries.test.ts`
   to verify `loadCapillariesSkills()` picks it up and validates the layout.
