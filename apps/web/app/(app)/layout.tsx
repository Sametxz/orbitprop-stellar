import type { Metadata } from "next";
import "../globals.css";

export const metadata: Metadata = {
  title: "OrbitProp",
  description: "Transparent prop-trading challenges on Stellar. Rules and prices are on-chain.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
