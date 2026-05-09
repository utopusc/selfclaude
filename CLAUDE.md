<!-- GSD:project-start source:PROJECT.md -->
## Project

**selfclaude — AI Computer in a Box**

A single Docker image that turns any Mac into a self-hosted AI personal computer: spin up the container, open a browser to localhost, paste your Anthropic API key, and add any website as a "WebApp" — the container spawns Chrome inside its own X server, streams it back via VNC, and lets you teach the AI assistant arbitrary skills by demonstration. The container also exposes itself as an MCP HTTP server, so the user's host-side Claude Code or Claude Desktop can drive the same WebApps and replay learned skills as tool calls.


**Core Value:** **One `docker run` command produces a usable AI computer that can browse, learn, and be driven from outside via MCP — no host install, no Linux box, no subscription broker.**

If everything else fails, this must work: the user opens a browser, sees a streamed Chrome window, demonstrates a workflow, and watches the AI replay it.

### Constraints

- **Time**: Hackathon is 5 hours; we are pre-building so time pressure is reduced, but demo polish matters more than feature breadth.
- **Tech**: Single Docker image — everything in one container. Node.js + Anthropic SDK + MCP SDK + better-sqlite3 + chromium-browser + Xvfb + x11vnc + xdotool + wmctrl + noVNC.
- **Platform**: Must work on Mac. Build with `--platform linux/amd64` (Rosetta) by default; arm64 native is a nice-to-have. Docker memory ≥2GB recommended.
- **Network**: Container reaches `api.anthropic.com` directly via host network. No internal services beyond what's in the image.
- **Demo**: 3-minute walkthrough must hit all five Active requirements categories (run, add webapp, teach, replay, MCP from external Claude).
- **Code budget**: ~800 lines total Node code (≈400 lifted from Selfclaude, ≈400 fresh). Avoid React build step — vanilla JS for UI keeps build simple.
<!-- GSD:project-end -->

<!-- GSD:stack-start source:STACK.md -->
## Technology Stack

Technology stack not yet documented. Will populate after codebase mapping or first phase.
<!-- GSD:stack-end -->

<!-- GSD:conventions-start source:CONVENTIONS.md -->
## Conventions

Conventions not yet established. Will populate as patterns emerge during development.
<!-- GSD:conventions-end -->

<!-- GSD:architecture-start source:ARCHITECTURE.md -->
## Architecture

Architecture not yet mapped. Follow existing patterns found in the codebase.
<!-- GSD:architecture-end -->

<!-- GSD:skills-start source:skills/ -->
## Project Skills

No project skills found. Add skills to any of: `.claude/skills/`, `.agents/skills/`, `.cursor/skills/`, `.github/skills/`, or `.codex/skills/` with a `SKILL.md` index file.
<!-- GSD:skills-end -->

<!-- GSD:workflow-start source:GSD defaults -->
## GSD Workflow Enforcement

Before using Edit, Write, or other file-changing tools, start work through a GSD command so planning artifacts and execution context stay in sync.

Use these entry points:
- `/gsd-quick` for small fixes, doc updates, and ad-hoc tasks
- `/gsd-debug` for investigation and bug fixing
- `/gsd-execute-phase` for planned phase work

Do not make direct repo edits outside a GSD workflow unless the user explicitly asks to bypass it.
<!-- GSD:workflow-end -->



<!-- GSD:profile-start -->
## Developer Profile

> Profile not yet configured. Run `/gsd-profile-user` to generate your developer profile.
> This section is managed by `generate-claude-profile` -- do not edit manually.
<!-- GSD:profile-end -->
