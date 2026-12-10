import { vestedQuantity } from "@contracts-library/meshjs";
import { headroom, type LiveState, lovelaceIn } from "@mandate/sdk";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  ada,
  deployment,
  explorer,
  makeProvider,
  type Provider,
  type ProviderChoice,
  readState,
  readTape,
  recordedEvidence,
  saveChoice,
  savedChoice,
  scripts,
  short,
  type TapeEntry,
} from "./chain";
import { attacks, evaluate, type Verdict } from "./lab";
import { Ring } from "./Ring";

type Load<T> = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; value: T };

const cfg = deployment.config;
const cap = BigInt(cfg.cap);
const REFRESH_MS = 30_000;

function relative(ms: number): string {
  const days = Math.round(ms / 86_400_000);
  if (Math.abs(days) >= 1) return `${days} day${Math.abs(days) === 1 ? "" : "s"}`;
  const hours = Math.round(ms / 3_600_000);
  if (Math.abs(hours) >= 1) return `${hours} h`;
  return `${Math.max(Math.round(ms / 60_000), 0)} min`;
}

function ago(ms: number): string {
  const s = Math.max(0, Date.now() - ms);
  if (s < 3_600_000) return `${Math.max(1, Math.round(s / 60_000))} min ago`;
  if (s < 86_400_000) return `${Math.round(s / 3_600_000)} h ago`;
  return `${Math.round(s / 86_400_000)} d ago`;
}

const dateOf = (ms: number) =>
  new Date(ms).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function App() {
  const [choice, setChoice] = useState<ProviderChoice>(savedChoice);
  const provider = useMemo<Provider | null>(() => {
    try {
      return makeProvider(choice);
    } catch {
      return null;
    }
  }, [choice]);
  const [live, setLive] = useState<Load<LiveState>>({ status: "loading" });
  const [tape, setTape] = useState<Load<TapeEntry[]>>({ status: "loading" });
  const [now, setNow] = useState(Date.now());
  const [settingsOpen, setSettingsOpen] = useState(false);

  const refresh = useCallback(async () => {
    if (!provider) {
      setLive({ status: "error", message: "Add a Blockfrost preprod project id, or switch back to Koios." });
      return;
    }
    setNow(Date.now());
    try {
      setLive({ status: "ready", value: await readState(provider) });
    } catch (err) {
      setLive({ status: "error", message: String((err as Error)?.message ?? err).slice(0, 200) });
    }
    try {
      setTape({ status: "ready", value: await readTape(provider, choice) });
    } catch (err) {
      setTape({ status: "error", message: String((err as Error)?.message ?? err).slice(0, 200) });
    }
  }, [provider, choice]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(t);
  }, [refresh]);

  return (
    <>
      <header className="bar">
        <div className="container bar__inner">
          <a className="wordmark" href="#top" aria-label="mandate console, top">
            mandate
          </a>
          <span className="readout bar__net">preprod</span>
          <nav className="bar__nav" aria-label="console">
            <a href="#window">window</a>
            <a href="#channels">channels</a>
            <a href="#lab">attack lab</a>
            <a href="https://github.com/psraghothamrao8/mandate">source</a>
          </nav>
          <button
            type="button"
            className="btn btn--quiet bar__provider"
            aria-expanded={settingsOpen}
            aria-controls="provider"
            onClick={() => setSettingsOpen((o) => !o)}
          >
            {choice.kind === "blockfrost" ? "blockfrost" : choice.key ? "koios, with token" : "koios, public"}
          </button>
        </div>
        {settingsOpen && (
          <ProviderForm
            choice={choice}
            onSave={(c) => {
              saveChoice(c);
              setChoice(c);
              setSettingsOpen(false);
            }}
          />
        )}
      </header>

      <main id="top" className="container console">
        <section className="intro" aria-labelledby="intro-head">
          <h1 id="intro-head">an agent’s treasury, held to its mandate</h1>
          <p className="lead">
            An AI agent spends from this wallet on Cardano preprod. Validators, not the agent, decide what it may do.
          </p>
        </section>

        {live.status === "error" ? (
          <ErrorPanel message={live.message} onRetry={refresh} onSettings={() => setSettingsOpen(true)} />
        ) : (
          <>
            <div className="grid grid--top">
              <section id="window" className="well well--blueprint" aria-labelledby="window-head" aria-busy={live.status === "loading"}>
                <div className="well__head">
                  <h2 id="window-head">the window</h2>
                  <p className="muted">what the agent moved in the last {cfg.buckets} hours, hour by hour</p>
                </div>
                {live.status === "ready" ? (
                  <Ring state={live.value.guard} cap={cap} buckets={cfg.buckets} bucketMs={cfg.bucketMs} now={now} />
                ) : (
                  <div className="skeleton skeleton--ring" aria-hidden="true" />
                )}
              </section>

              <section className="vault" aria-labelledby="vault-head" aria-busy={live.status === "loading"}>
                <h2 id="vault-head" className="visually-hidden">the vault</h2>
                <Vault live={live.status === "ready" ? live.value : null} now={now} />
              </section>
            </div>

            <div className="grid grid--mid">
              <section id="channels" aria-labelledby="channels-head">
                <div className="section-head">
                  <h2 id="channels-head">channels</h2>
                  <p className="muted">prepaid lines the agent pays per call, by signed voucher</p>
                </div>
                <Channels live={live.status === "ready" ? live.value : null} now={now} />
              </section>
              <section aria-labelledby="tape-head">
                <div className="section-head">
                  <h2 id="tape-head">the tape</h2>
                  <p className="muted">the wallet’s recent transactions</p>
                </div>
                <Tape tape={tape} />
              </section>
            </div>

            <section id="lab" className="lab" aria-labelledby="lab-head">
              <div className="section-head section-head--row">
                <div>
                  <h2 id="lab-head">attack lab</h2>
                  <p className="muted">
                    Each attack is built against the live wallet and judged here, in your browser, by the deployed
                    validators. Nothing is signed or sent.
                  </p>
                </div>
              </div>
              <Lab provider={provider} live={live.status === "ready" ? live.value : null} />
            </section>
          </>
        )}
      </main>

      <footer className="container foot">
        <p className="muted">
          Deployed {dateOf(Date.parse(deployment.createdAt))}. Wallet{" "}
          <a className="readout" href={`https://preprod.cardanoscan.io/address/${scripts.walletAddress}`}>
            {short(scripts.walletAddress, 12)}
          </a>
          , guard <span className="readout">{short(scripts.guardHash)}</span>, channel{" "}
          <span className="readout">{short(scripts.channelHash)}</span>, router{" "}
          <span className="readout">{short(scripts.refillHash)}</span>.
        </p>
        <p className="muted">
          Built on cardano-init and ContractsLibrary for the Cardano DevX Hackathon. Test ADA only.
        </p>
      </footer>
    </>
  );
}

// -------------------------------------------------------------------- vault

function Vault({ live, now }: { live: LiveState | null; now: number }) {
  if (!live) {
    return (
      <dl className="rows" aria-hidden="true">
        {Array.from({ length: 6 }, (_, i) => (
          <div className="row" key={i}>
            <dt className="skeleton skeleton--label" />
            <dd className="skeleton skeleton--value" />
          </div>
        ))}
      </dl>
    );
  }
  const left = headroom(live.guard, cap, cfg.buckets, cfg.bucketMs, now);
  const sessionLeft = cfg.sessionExpiry - now;
  const budget = deployment.budget;
  const streamed = vestedQuantity(BigInt(budget.total), budget.startTime, budget.endTime, now);
  const stillLocked = live.budget ? lovelaceIn(live.budget) : 0n;
  const claimable = live.budget ? stillLocked - (BigInt(budget.total) - streamed) : 0n;

  return (
    <>
      <div className="balance">
        <p className="muted">in the vault</p>
        <p className="figure balance__figure">
          {ada(lovelaceIn(live.wallet))}
          <span className="readout balance__unit">ada</span>
        </p>
      </div>
      <dl className="rows">
        <div className="row">
          <dt>agent may still move</dt>
          <dd className="num">{ada(left)} ada</dd>
        </div>
        <div className="row">
          <dt>agent session</dt>
          <dd className="num">{sessionLeft > 0 ? `ends in ${relative(sessionLeft)}` : "ended, approver only"}</dd>
        </div>
        <div className="row">
          <dt>budget stream</dt>
          <dd className="num">
            {ada(stillLocked)} ada left of {ada(BigInt(budget.total), 0)}
          </dd>
        </div>
        <div className="row">
          <dt>refill ready</dt>
          <dd className="num">{claimable > 0n ? `${ada(claimable)} ada` : "nothing yet"}</dd>
        </div>
        <div className="row">
          <dt>signers</dt>
          <dd>agent or approver, 1 of 2</dd>
        </div>
        <div className="row">
          <dt>allowed payees</dt>
          <dd className="readout">{short(deployment.roles.payee, 14)}</dd>
        </div>
        <div className="row">
          <dt>fee cap</dt>
          <dd className="num">{ada(cfg.maxFee)} ada per spend</dd>
        </div>
      </dl>
    </>
  );
}

// ----------------------------------------------------------------- channels

function Channels({ live, now }: { live: LiveState | null; now: number }) {
  if (!live) return <div className="skeleton skeleton--table" aria-hidden="true" />;
  if (live.channels.length === 0) {
    return (
      <div className="empty">
        <p>No channel is open. The agent opens one from the wallet, under the mandate:</p>
        <code className="readout">just -f off-chain/Justfile channel 25</code>
      </div>
    );
  }
  return (
    <table className="table">
      <thead>
        <tr>
          <th scope="col">payee</th>
          <th scope="col" className="num">paid</th>
          <th scope="col" className="num">left</th>
          <th scope="col">returns to the wallet</th>
        </tr>
      </thead>
      <tbody>
        {live.channels.map((c) => (
          <tr key={`${c.utxo.input.txHash}#${c.utxo.input.outputIndex}`}>
            <td className="readout">{short(c.datum.payee, 8)}</td>
            <td className="num">{ada(c.datum.claimed)}</td>
            <td className="num">{ada(lovelaceIn(c.utxo))}</td>
            <td>{c.datum.timeout > now ? `in ${relative(c.datum.timeout - now)}` : "now, anyone may close it"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// --------------------------------------------------------------------- tape

function Tape({ tape }: { tape: Load<TapeEntry[]> }) {
  if (tape.status === "loading") return <div className="skeleton skeleton--table" aria-hidden="true" />;
  if (tape.status === "error") return <p className="muted">The history could not be read: {tape.message}</p>;
  if (tape.value.length === 0) return <p className="muted">No transactions yet.</p>;
  return (
    <ol className="tape">
      {tape.value.map((t) => (
        <li key={t.hash} className="tape__row">
          <span className="tape__kind">{t.kind}</span>
          <span className="muted tape__time">{ago(t.time)}</span>
          <span className="num tape__amount">{t.amount !== null ? `${ada(t.amount)} ada` : ""}</span>
          <span className="num tape__after">{t.walletAfter !== null ? `${ada(t.walletAfter)} after` : ""}</span>
          <a className="readout tape__hash" href={explorer(t.hash)}>
            {short(t.hash)}
          </a>
        </li>
      ))}
    </ol>
  );
}

// ---------------------------------------------------------------------- lab

function Lab({ provider, live }: { provider: Provider | null; live: LiveState | null }) {
  const [verdicts, setVerdicts] = useState<Record<string, Verdict | "running">>({});
  const [running, setRunning] = useState(false);

  async function run(ids: string[]) {
    if (!provider || !live) return;
    setRunning(true);
    for (const id of ids) {
      const attack = attacks.find((a) => a.id === id);
      if (!attack) continue;
      setVerdicts((v) => ({ ...v, [id]: "running" }));
      const verdict = await evaluate(provider, live, attack);
      setVerdicts((v) => ({ ...v, [id]: verdict }));
    }
    setRunning(false);
  }

  const ready = Boolean(provider && live);
  return (
    <>
      <div className="lab__actions">
        <button
          type="button"
          className="btn btn--primary"
          disabled={!ready || running}
          onClick={() => void run(attacks.map((a) => a.id))}
        >
          {running ? "judging" : "run every attack"}
        </button>
        <p className="muted">
          Last recorded from the command line: {recordedEvidence.filter((e) => e.outcome === "rejected").length} of{" "}
          {recordedEvidence.length} stopped.
        </p>
      </div>
      <table className="table lab__table">
        <thead>
          <tr>
            <th scope="col">attack</th>
            <th scope="col">what it tries</th>
            <th scope="col">should stop it</th>
            <th scope="col">verdict</th>
            <th scope="col">
              <span className="visually-hidden">run</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {attacks.map((a) => {
            const v = verdicts[a.id];
            return (
              <tr key={a.id}>
                <th scope="row" className="lab__name">{a.name}</th>
                <td>{a.story}</td>
                <td className="readout">{a.stoppedBy ?? "nothing, it should pass"}</td>
                <td aria-live="polite">
                  <VerdictCell v={v} expectPass={a.stoppedBy === null} />
                </td>
                <td className="lab__run">
                  <button
                    type="button"
                    className="btn btn--quiet"
                    disabled={!ready || running}
                    onClick={() => void run([a.id])}
                    aria-label={`run ${a.name}`}
                  >
                    run
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

function VerdictCell({ v, expectPass }: { v: Verdict | "running" | undefined; expectPass: boolean }) {
  if (v === undefined) return <span className="muted">not run</span>;
  if (v === "running") return <span className="muted">evaluating</span>;
  if (v.outcome === "stopped") {
    return (
      <span className={expectPass ? "verdict verdict--passed" : "verdict verdict--stopped"}>
        stopped by <span className="readout">{v.by}</span>
        <span className="muted verdict__ms"> in {Math.round(v.ms)} ms</span>
        {v.trace && (
          <details className="trace">
            <summary>evaluator trace</summary>
            <pre className="readout">{v.trace}</pre>
          </details>
        )}
      </span>
    );
  }
  if (v.outcome === "passed") {
    return expectPass ? (
      <span className="verdict verdict--stopped">
        passed every script<span className="muted verdict__ms"> in {Math.round(v.ms)} ms</span>
      </span>
    ) : (
      <span className="verdict verdict--passed">passed every script</span>
    );
  }
  if (v.outcome === "unavailable") return <span className="muted">{v.detail}</span>;
  return (
    <span className="verdict verdict--error" title={v.detail}>
      could not evaluate: {v.detail.slice(0, 80)}
    </span>
  );
}

// --------------------------------------------------------- provider + error

function ProviderForm({ choice, onSave }: { choice: ProviderChoice; onSave: (c: ProviderChoice) => void }) {
  const [kind, setKind] = useState(choice.kind);
  const [key, setKey] = useState(choice.key);
  return (
    <form
      id="provider"
      className="container provider"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ kind, key: key.trim() });
      }}
    >
      <fieldset className="provider__kind">
        <legend>read preprod through</legend>
        <label>
          <input type="radio" name="kind" checked={kind === "koios"} onChange={() => setKind("koios")} /> koios
        </label>
        <label>
          <input type="radio" name="kind" checked={kind === "blockfrost"} onChange={() => setKind("blockfrost")} />{" "}
          blockfrost
        </label>
      </fieldset>
      <label className="provider__key">
        <span>{kind === "blockfrost" ? "preprod project id" : "token, optional"}</span>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder={kind === "blockfrost" ? "preprod…" : "leave empty for the public tier"}
        />
      </label>
      <button type="submit" className="btn btn--primary">
        use it
      </button>
      <p className="muted provider__note">The key stays in this browser and only goes to the provider you pick.</p>
    </form>
  );
}

function ErrorPanel({ message, onRetry, onSettings }: { message: string; onRetry: () => void; onSettings: () => void }) {
  return (
    <section className="well error" role="alert">
      <h2>the chain did not answer</h2>
      <p>{message}</p>
      <p className="muted">The public Koios tier is rate limited. A Blockfrost preprod key, or a Koios token, fixes that.</p>
      <div className="error__actions">
        <button type="button" className="btn btn--primary" onClick={onRetry}>
          try again
        </button>
        <button type="button" className="btn btn--quiet" onClick={onSettings}>
          set a provider key
        </button>
      </div>
    </section>
  );
}
