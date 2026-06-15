// The shape every template returns. Subject + html + text are computed
// together so a template owns its three artifacts in one place (no separate
// subject map, no separate text fallback file).

export interface RenderedEmail {
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}
