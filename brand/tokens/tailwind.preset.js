/**
 * Woodstack Tailwind CSS v3 Preset — Brand Kit v2 Carbon & Coral-Rose
 * Copyright 2026 Jamie Klopp — GNU AGPLv3 + Commercial License
 */
module.exports = {
  theme: {
    extend: {
      colors: {
        woodstack: {
          carbon: "#111318",
          slate: "#1C2028",
          "slate-border": "#252A34",
          white: "#FFFFFF",
          alabaster: "#FAFAFA",
          soft: "#F4F4F5",
          border: "#E4E4E7",
          orange: "#F43F5E",
          "orange-hover": "#E11D48",
          "orange-highlight": "#FB7185",
          "orange-tint": "#FEF0F2",
        },
      },
      fontFamily: {
        display: ["Geist", "-apple-system", "BlinkMacSystemFont", "sans-serif"],
        sans: ["Inter", "-apple-system", "BlinkMacSystemFont", "sans-serif"],
        mono: ["JetBrains Mono", "ui-monospace", "SFMono-Regular", "monospace"],
      },
      letterSpacing: {
        wordmark: "-0.032em",
      },
      borderRadius: {
        "ws-sm": "6px",
        "ws-md": "10px",
        "ws-lg": "14px",
      },
    },
  },
};
