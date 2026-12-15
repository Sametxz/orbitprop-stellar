import type { Metadata } from "next";
import { NotFound } from "@/components/app/NotFound";
import { fonts } from "@/lib/fonts";
import "./base.css";
import "./(app)/app.css";

export const metadata: Metadata = { title: "Page not found | OrbitProp" };

/** For addresses no route matches. It stands alone: the site has two root layouts, and neither applies. */
export default function GlobalNotFound() {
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
