# `@ipab/viewer-sdk`

Layer 2 IPAB Viewer SDK: read-only human viewing in the browser, structured
pointing/selection feedback, and Agent-driven editing with in-place live session
sync.

## Architecture

`@ipab/viewer-sdk` unifies viewing and Agent-driven editing into a single
`defineViewer` / `createViewerSession` / `runViewer` model with strict
capability separation:

- **Human View (Browser, `@ipab/viewer-sdk/view`)**: Read-only rendering of
  `session_state` (`model` + `meta`), read-only `queries`, lifecycle hooks
  (`close`), and citation-based element selection via `mountViewerSelection`
  (`data-ipab-target` DOM strategy or custom strategy), syncing `[1]`, `[2]`
  citations to the model via standard MCP Apps `ui/update-model-context`.
- **Agent / Model (Node MCP Server, `@ipab/viewer-sdk`)**: Full access to
  read-only `queries` (`visibility: ["model", "app"]`), plus exclusive
  `visibility: ["model"]` access to write `operators`, `save`, `load_bundle`,
  `restore_draft`, and `discard_draft`.
- **In-Place Live Sync (`load_bundle`)**: When an Agent produces or receives a
  new Bundle CID, calling `load_bundle({ bundleCid })` validates the CID,
  decodes it through the matching declared codec, atomically updates the session
  state, increments `revision`, and reports the update so the host pushes
  `ui/notifications/session-updated` to refresh the open View in-place without
  reopening.

## Node Entry (`@ipab/viewer-sdk`)

```ts
import { z } from "zod";
import { defineViewer, readViewerFile, runViewer } from "@ipab/viewer-sdk";

const DocModel = z.object({ title: z.string(), body: z.string() }).strict();

const viewer = defineViewer({
  name: "my-doc-viewer",
  version: "1.0.0",
  model: DocModel,
  codecs: [
    {
      type: { contentType: "application/json" },
      async load(bundle, ctx) {
        const bytes = await readViewerFile(
          await bundle.readFile(bundle.manifest.entry, ctx),
          1024 * 1024,
          ctx.signal,
        );
        return JSON.parse(new TextDecoder().decode(bytes)) as z.infer<
          typeof DocModel
        >;
      },
      save(model, { bundle }) {
        return {
          [bundle.manifest.entry]: new TextEncoder().encode(
            JSON.stringify(model),
          ),
        };
      },
    },
  ],
  queries: {
    get_summary: {
      description: "Read document title and length",
      input: z.object({}).strict(),
      viewUri: "ui://doc/main",
      execute(model) {
        return {
          content: [
            {
              type: "text",
              text: `${model.title} (${model.body.length} chars)`,
            },
          ],
        };
      },
    },
  },
  operators: {
    set_title: {
      description: "Update the document title",
      input: z.object({ title: z.string().min(1) }).strict(),
      apply(prev, input) {
        return {
          model: { ...prev, title: input.title },
          result: {
            content: [
              { type: "text", text: `Updated title to ${input.title}` },
            ],
          },
        };
      },
    },
  },
  views: [
    {
      resourceUri: "ui://doc/main",
      name: "Document Viewer",
      entry: "resources/mcp/view.html",
    },
  ],
});

await runViewer({ viewer });
```

## Browser Entry (`@ipab/viewer-sdk/view`)

Use `@ipab/viewer-sdk/view` in self-contained HTML views to connect to the host,
subscribe to live `session_state` updates (including `load_bundle` refreshes),
and mount citation-based selection (`mountViewerSelection`) so humans can pick
elements as `[1]`, `[2]` and reference them directly in chat.

```ts
import { bootViewer, mountViewerSelection } from "@ipab/viewer-sdk/view";

interface DocModel {
  title: string;
  paragraphs: string[];
}

const root = document.getElementById("app")!;
const runtime = await bootViewer<DocModel>({
  appInfo: { name: "my-doc-viewer", version: "1.0.0" },
});

function render(model: DocModel): void {
  root.innerHTML = model.paragraphs
    .map(
      (text, idx) =>
        `<p data-ipab-target="p:${String(idx + 1)}"
            data-ipab-label="Paragraph ${String(idx + 1)}"
            data-ipab-kind="paragraph"
            data-ipab-excerpt="${text.slice(0, 80)}">${text}</p>`,
    )
    .join("");
}

render(runtime.current.model);

const selection = mountViewerSelection(runtime, {
  strategy: { type: "dom", root },
  position: "bottom-right",
  zIndex: { overlay: 1000, dock: 1001 },
});

// Optional: highlight a sub-region of a DOM target (ratio 0..1 or px).
selection.addTarget({
  locator: "p:1",
  label: "Paragraph 1 (lead)",
  region: { x: 0, y: 0, width: 0.5, height: 1, unit: "ratio" },
});

runtime.subscribe((state) => {
  render(state.model);
  selection.syncDom();
});
```

## Tool Visibility Matrix

| Tool                 | Visibility         | Notes                                                                                                   |
| -------------------- | ------------------ | ------------------------------------------------------------------------------------------------------- |
| Declared `queries`   | `["model", "app"]` | `readOnlyHint: true`                                                                                    |
| Declared `operators` | `["model"]`        | Registered only when `!session.readOnly`                                                                |
| `save`               | `["model"]`        | Registered only when `!session.readOnly`                                                                |
| `load_bundle`        | `["model"]`        | In-place live sync to a new Bundle CID (`force?: boolean` required when unsaved edits or a draft exist) |
| `set_citations`      | `["model"]`        | Patch citations (`citations?: []`), panel (`panelOpen`), `picking`, `focus` (locator or ref), `scroll`  |
| `restore_draft`      | `["model"]`        | Registered only when `!session.readOnly && pendingDraft !== null`                                       |
| `discard_draft`      | `["model"]`        | Registered only when `pendingDraft !== null`                                                            |
| `session_state`      | `["app"]`          | `readOnlyHint: true`; returns `{ model, meta }`                                                         |
| `close`              | `["app"]`          | Graceful close and `confirmedCid` submission                                                            |
| `session_suspend`    | `["app"]`          | Internal host suspend hook                                                                              |
