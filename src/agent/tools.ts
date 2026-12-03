import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';

const ref = z.string().regex(/^e\d+$/, 'a ref like e12 from the latest snapshot');

/** zod schemas validate every tool input: with eager input streaming the server no longer does. */
export const TOOL_INPUTS = {
  snapshot: z.object({}).strict(),
  open: z.object({ route: z.string().min(1) }).strict(),
  click: z.object({ ref }).strict(),
  fill: z.object({ ref, text: z.string() }).strict(),
  select: z.object({ ref, option: z.string().min(1) }).strict(),
  press: z.object({ key: z.enum(['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp']) }).strict(),
  screenshot: z.object({}).strict(),
  say: z.object({ text: z.string().min(1) }).strict(),
} as const;

export type ToolName = keyof typeof TOOL_INPUTS;

const REF_PROP = { type: 'string', description: 'Element ref from the latest page snapshot, e.g. "e12".' } as const;

const defs: { name: ToolName; description: string; properties: Record<string, unknown> }[] = [
  { name: 'snapshot', description: 'Read the current page again (route, heading, alerts and elements with refs). Use it after waiting or when unsure what is on screen.', properties: {} },
  { name: 'open', description: 'Open an EspoCRM page by hash route, e.g. "#Lead", "#Lead/create", "#Account/view/<id>". Only CRM routes are allowed. Returns the new page.', properties: { route: { type: 'string', description: 'Hash route starting with #.' } } },
  { name: 'click', description: 'Click an element (button, link, row link, tab). Returns the page after it settles.', properties: { ref: REF_PROP } },
  { name: 'fill', description: 'Replace the text of a text field. Returns the page after it settles.', properties: { ref: REF_PROP, text: { type: 'string', description: 'The full new value.' } } },
  { name: 'select', description: 'Choose an option in a dropdown field (e.g. Status). If the option does not exist the error lists the options.', properties: { ref: REF_PROP, option: { type: 'string', description: 'Visible option label, e.g. "In Process".' } } },
  { name: 'press', description: 'Press a key in the focused element: Enter (e.g. to search), Escape (close a popup), Tab, ArrowDown, ArrowUp.', properties: { key: { type: 'string', enum: ['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp'] } } },
  { name: 'screenshot', description: 'Look at the page as an image. Only when the snapshot is not enough (layout, colours, something missing from the snapshot).', properties: {} },
  { name: 'say', description: 'Speak a short progress update to the user now, without ending your turn, e.g. before a step that takes a few seconds.', properties: { text: { type: 'string', description: 'One short spoken sentence.' } } },
];

export const TOOLS: Anthropic.Tool[] = defs.map((d) => ({
  name: d.name,
  description: d.description,
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: 'object',
    properties: d.properties,
    required: Object.keys(d.properties),
    additionalProperties: false,
  },
}));
