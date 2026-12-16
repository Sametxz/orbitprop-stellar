import { Mona_Sans, Reddit_Mono } from "next/font/google";

// The width axis sets the condensed headings. base.css has its own stand-in
// faces with matching widths, so next/font's generated one is off.
const sans = Mona_Sans({ subsets: ["latin"], axes: ["wdth"], variable: "--font-mona", display: "swap", adjustFontFallback: false });
const mono = Reddit_Mono({ subsets: ["latin"], variable: "--font-mono", display: "swap", preload: false });

/** Classes for <html>: they define the font variables base.css uses. */
export const fonts = `${sans.variable} ${mono.variable}`;
