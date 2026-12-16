import { Head } from "./ui";

export function NotFound() {
  return (
    <Head title="Nothing here.">
      <p className="lead">This address has no page. The challenge, plan or trader in it may not exist on this network.</p>
      <div className="row cta">
        <a className="btn" href="/">
          Go to the start page
        </a>
        <a className="link" href="/dashboard">
          Your challenges
        </a>
      </div>
    </Head>
  );
}
