# packages/

Shared packages consumed by the apps. Each exposes its API through explicit `exports` subpaths, and `contracts` and `core` stay free of React, Hono, the DOM and Node-only APIs ([AGENTS.md](../AGENTS.md#repository-layout)).

| Package | What it holds |
| --- | --- |
| [`config/`](config/CONTEXT.md) | Shared TypeScript, ESLint, Prettier and Vitest presets |
| [`contracts/`](contracts/CONTEXT.md) | Zod schemas shared by the API and clients |
| [`core/`](core/CONTEXT.md) | Pure domain logic shared by clients |
| [`tokens/`](tokens/CONTEXT.md) | Design tokens |
