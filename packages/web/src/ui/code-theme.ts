// ─────────────────────────────────────────────────────────────────────────────
//  Viewport syntax themes: warm monochrome, shared by getviewport.com and
//  docs.getviewport.com (the docs copy this file with `npm run sync:lineup`).
//  Ink for code, muted grey for keys and punctuation, one warm accent for
//  literals, faint italic for comments. No blue or purple.
//  Dependency-free on purpose.
// ─────────────────────────────────────────────────────────────────────────────

type Theme = {
  name: string
  type: "light" | "dark"
  colors: Record<string, string>
  settings: Array<{ scope?: string | string[]; settings: { foreground?: string; fontStyle?: string } }>
}

function theme(name: string, type: "light" | "dark", c: { bg: string; ink: string; key: string; lit: string; dim: string }): Theme {
  return {
    name,
    type,
    colors: { "editor.background": c.bg, "editor.foreground": c.ink },
    settings: [
      { settings: { foreground: c.ink } },
      { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: c.dim, fontStyle: "italic" } },
      {
        scope: ["string", "constant.numeric", "constant.language", "constant.other", "markup.inline.raw", "string.unquoted"],
        settings: { foreground: c.lit },
      },
      {
        scope: [
          "entity.name.tag",
          "support.type.property-name",
          "meta.object-literal.key",
          "variable.other.property",
          "variable.object.property",
          "variable.parameter",
          "entity.other.attribute-name",
        ],
        settings: { foreground: c.key },
      },
      { scope: ["keyword", "storage", "storage.type", "storage.modifier", "keyword.operator.new"], settings: { foreground: c.key } },
      { scope: ["punctuation", "meta.brace", "keyword.operator"], settings: { foreground: c.dim } },
      { scope: ["entity.name.function", "support.function", "entity.name.type", "support.class", "entity.name.class"], settings: { foreground: c.ink } },
    ],
  }
}

export const codeThemeLight = theme("viewport-light", "light", {
  bg: "#ffffff",
  ink: "#232420",
  key: "#66665f",
  lit: "#8a4f12",
  dim: "#8f8f88",
})

export const codeThemeDark = theme("viewport-dark", "dark", {
  bg: "#1c1c1a",
  ink: "#ecece6",
  key: "#b0b0a8",
  lit: "#e0a866",
  dim: "#85857e",
})
