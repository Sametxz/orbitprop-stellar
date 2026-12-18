import "./frame.css";
import "./top.css";
import "./chart.css";
import "./dock.css";
import "./books.css";

/**
 * The terminal brings its own bar, and fills the window. Its styles stay in
 * the document after a visit, so every rule is scoped to `.term`.
 */
export default function TerminalLayout({ children }: { children: React.ReactNode }) {
  return children;
}
