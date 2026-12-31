# Krishna Dental Clinic — Antigravity Skills Pack

This pack is a project-level starting kit assembled from the ZIP repositories supplied by the user. It includes selected skill folders, project instructions, a design brief, prompts and selected design-system references.

## Included skills
- `taste-skill` — primary frontend design/craft workflow.
- `impeccable` — interface critique, polish and audits.
- `awwwards` — high-craft art direction and web experience guidance.
- `jury` — independent website evaluation.
- `hallmark` — optional alternative design method; do not combine its rules indiscriminately with other design skills.

All included skill folders retain their supporting files from the source archives. Review each `SKILL.md` and its license before use or redistribution.

## Important distinction: React Bits
React Bits is a component library, not an agent skill. Its full repository is intentionally not copied into this pack because it is very large and should not be installed wholesale. Browse components at https://reactbits.dev/ and install only the specific components required by the project. Follow the component's own installation and dependency instructions.

## Install in Antigravity
1. Back up or commit the existing website project.
2. Extract this ZIP into the root of the Krishna Dental Clinic project. Merge the `.agents` folder with any existing `.agents` folder; do not delete existing skills.
3. Confirm that the project root contains `AGENTS.md`, `DESIGN.md` and `.agents/skills/`.
4. Reload the Antigravity workspace or start a fresh agent conversation.
5. Ask the agent to list the skill files it can read. If a skill is not discovered, check that its `SKILL.md` is at `.agents/skills/<skill-name>/SKILL.md`.
6. For Impeccable, its upstream supported installer is also available: `npx impeccable install`. Use the installer if the bundled scripts do not resolve correctly in Antigravity; inspect the changes before accepting them.
7. Start with Prompt 01 in `prompts/ANTIGRAVITY_PROMPTS.md`. Do not ask the agent to redesign the entire site before it has audited the existing code and functionality.

## Suggested usage
- Everyday design work: `taste-skill`.
- Review an existing page: `impeccable` critique/audit.
- Explore a more distinctive concept: `awwwards`, with the healthcare constraints in `AGENTS.md`.
- Independent visual review: `jury`.
- Use `hallmark` only when deliberately choosing its alternate methodology.

## Optional source repositories not bundled as installed skills
These were reviewed but are not part of the default installation:
- React Bits: https://github.com/DavidHDev/react-bits — actual React components; install selectively.
- Awesome Design MD: selected Apple, Airbnb and Stripe `DESIGN.md` references are included under `references/awesome-design-md/`. Treat them as learning references, not templates to copy.
- Site Clone: use only for authorized analysis/reconstruction of sites; not needed for normal clinic-site development.
- Oil Motion: specialized scroll/pointer/touch-driven video animation; unnecessary for routine UI motion.
- Animate: creates procedural animated videos; not a normal website component library.
- Blender-to-Web, Blueprint and AnyMachine: specialized 3D/modeling workflows; not needed for the current clinic website.

## Source and licensing note
The source ZIPs contain independent projects with their own licenses and attribution requirements. This pack preserves the selected skills' files but does not grant additional rights. Check each included `LICENSE` file and each component's license before production use. Keep third-party notices where required.
