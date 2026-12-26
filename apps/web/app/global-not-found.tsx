import type { Metadata } from "next";
import { connection } from "next/server";
import { NotFound } from "@/components/app/NotFound";
import { fonts } from "@/lib/fonts";
import { SITE } from "@/lib/origin";
import "./base.css";
import "./(app)/app.css";

export const metadata: Metadata = { ...("metadataBase" in SITE && { metadataBase: SITE.metadataBase }), title: "Page not found | OrdealProp" };

/** For addresses no route matches. It stands alone: the site has two root layouts, and neither applies. */
export default async function GlobalNotFound() {
  await connection(); // rendered per request, so that its scripts get the policy's nonce
  return (
    <html lang="en" className={fonts}>
      <body className="on-dark">
        <main>
          <NotFound />
        </main>
      </body>
    </html>
  );
}
