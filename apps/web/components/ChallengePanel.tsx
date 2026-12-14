"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PropChallenge,
  Stage,
  TxPendingError,
  Unit,
  Venue,
  U64_MAX,
  type Deployment,
  type Evaluation,
  type Metric,
  type Network,
  type Signer,
} from "@orbitprop/sdk";
import { AccountPanel } from "./AccountPanel";
import { errorText, signed, tokens } from "@/lib/format";

const POLL_MS = 3_000;

const STAGES: Record<Stage, { label: string; tone: string }> = {
  [Stage.Phase1]: { label: "Phase 1", tone: "" },
  [Stage.Phase2]: { label: "Phase 2", tone: "" },
  [Stage.Funded]: { label: "Funded", tone: "good" },
  [Stage.Failed]: { label: "Failed", tone: "bad" },
};

/** Button text for the calls `evaluate` can offer; unknown ones show their name. */
const ACTIONS: Record<string, string> = {
  progress: "Move to the next stage",
  claim: "Claim payout",
  release: "Record the failure",
  advance: "Bring the account up to date",
};

/** A metric's value in its unit. */
function amount(m: Metric, v: bigint): string {
  switch (m.unit) {
    case Unit.Bps:
      return `${(Number(v) / 100).toFixed(2)}%`;
    case Unit.Seconds:
      return `${v.toString()} s`;
    default:
      return tokens(v);
  }
}

function MetricView({ m }: { m: Metric }) {
  const label = m.label.replace(/_/g, " ");
  if (m.goal <= 0n) {
    return (
      <div className="stat">
        <span className="label">{label}</span>
        <span className="value">{amount(m, m.value)}</span>
      </div>
    );
  }
  const pct = Math.max(0, Math.min(100, Number((m.value * 100n) / m.goal)));
  return (
    <div className="stat">
      <span className="label">{label}</span>
      <span className={m.value >= m.goal ? "value good" : "value"}>
        {m.unit === Unit.Token ? signed(m.value) : amount(m, m.value)}
        <span className="muted small"> of {amount(m, m.goal)}</span>
      </span>
      <span className="bar" aria-hidden>
        <span style={{ width: `${pct}%` }} />
      </span>
    </div>
  );
}

/**
 * A challenge as its program describes it: stage, generic metrics and the
 * calls available now, above the trading panel of its current account.
 */
export function ChallengePanel(props: { network: Network; deployment: Deployment; id: bigint; signer: Signer }) {
  const { network, deployment, id, signer } = props;
  const program = useMemo(
    () => new PropChallenge(network, deployment.contracts.prop_challenge.id, signer),
    [network, deployment, signer],
  );
  const venue = useMemo(() => new Venue(network, deployment.contracts.venue.id, signer), [network, deployment, signer]);
  const [evaluation, setEvaluation] = useState<Evaluation>();
  const [loadError, setLoadError] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState<string>();

  const refresh = useCallback(async () => {
    setEvaluation(await program.evaluate(id));
  }, [program, id]);

  const running = useRef(false);
  useEffect(() => {
    const tick = async () => {
      if (running.current) return;
      running.current = true;
      try {
        await refresh();
        setLoadError(undefined);
      } catch (e) {
        setLoadError(errorText(e));
      } finally {
        running.current = false;
      }
    };
    void tick();
    const t = setInterval(tick, POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);

  async function run(action: string) {
    setError(undefined);
    setNotice(undefined);
    setBusy(ACTIONS[action] ?? action);
    try {
      switch (action) {
        case "progress": {
          const stage = await program.progress(id);
          setNotice(stage === Stage.Funded ? "Passed. Your funded account is open." : `Now in ${STAGES[stage].label}.`);
          break;
        }
        case "claim":
          setNotice(`Paid ${tokens(await program.claim(id))} XLM to your wallet.`);
          break;
        case "release":
          await program.release(id);
          setNotice("Failure recorded; the reserve went back to the vault.");
          break;
        case "advance":
          if (evaluation) await venue.advance(evaluation.account, U64_MAX);
          break;
        default:
          throw new Error(`This page cannot run "${action}".`);
      }
      await refresh();
    } catch (e) {
      if (e instanceof TxPendingError) setNotice(errorText(e));
      else setError(errorText(e));
    } finally {
      setBusy(undefined);
    }
  }

  if (!evaluation) {
    return (
      <div className="panel">
        {loadError && <p className="error" role="alert">{loadError}</p>}
        <p className="muted">Loading challenge #{id.toString()}…</p>
      </div>
    );
  }
  const stage = STAGES[evaluation.stage];
  return (
    <>
      <div className="panel challenge">
        <div className="row">
          <h3>
            Challenge #{id.toString()} <span className={`pill ${stage.tone}`}>{stage.label}</span>
          </h3>
          <div className="net">
            {evaluation.actions.map((a) => (
              <button key={a} onClick={() => run(a)} disabled={!!busy}>
                {ACTIONS[a] ?? a}
              </button>
            ))}
          </div>
        </div>
        <div className="stats">
          {evaluation.metrics.map((m) => (
            <MetricView key={m.label} m={m} />
          ))}
        </div>
        {evaluation.stage !== Stage.Failed && !evaluation.actions.includes("progress") && evaluation.stage !== Stage.Funded && (
          <p className="muted small">
            Reach the profit target with every position closed, then move on. Breaking a floor fails the challenge.
          </p>
        )}
        {busy && <p className="notice">{busy}…</p>}
        {notice && <p className="notice">{notice}</p>}
        {error && <p className="error" role="alert">{error}</p>}
        {loadError && <p className="error" role="alert">{loadError}</p>}
      </div>
      <AccountPanel
        key={evaluation.account.toString()}
        network={network}
        deployment={deployment}
        account={evaluation.account}
        signer={signer}
      />
    </>
  );
}
