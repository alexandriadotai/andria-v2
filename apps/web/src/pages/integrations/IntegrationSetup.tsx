import type { Bot } from "@alexandria/contracts";
import { newClientId } from "@alexandria/core";
import { Button, OptionSelect, Spinner, toast } from "@alexandria/ui-web";
import { useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { IntegrationSetup } from "../../components/integrations/IntegrationSetup";
import { rpc } from "../../lib/query/rpc";

export function IntegrationSetupPage() {
  const navigate = useNavigate();
  const { t } = useLingui();
  const [bots, setBots] = useState<Bot[]>([]);
  const [botId, setBotId] = useState("");
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(false);
  const [startingSwarm, setStartingSwarm] = useState(false);
  useEffect(() => {
    setReady(false);
    setError(false);
    let cancelled = false;
    void rpc.bots
      .list()
      .then((rows) => {
        if (cancelled) return;
        if (!rows.length) {
          navigate("/onboarding", { replace: true });
          return;
        }
        setBots(rows);
        setBotId(rows[0]?.id ?? "");
        setReady(true);
      })
      .catch(() => {
        if (!cancelled) setError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [navigate]);
  return (
    <div className="min-h-full bg-background px-6 py-12">
      <div className="mx-auto max-w-[560px]">
        {bots.length > 1 ? (
          <OptionSelect
            aria-label={t`Bot`}
            value={botId || null}
            options={bots.map((bot) => ({ value: bot.id, label: bot.name }))}
            onValueChange={setBotId}
            className="mb-6"
          />
        ) : null}
        {ready ? (
          <>
            <IntegrationSetup
              botId={botId || undefined}
              onDone={() => navigate(bots.length ? "/app" : "/onboarding")}
            />
            {botId ? (
              <div className="mt-6 flex items-center justify-between gap-4 rounded-xl border border-border px-4 py-3">
                <div className="text-body-sm text-muted-foreground">
                  {t`Finished connecting apps? Run the parallel Onboarding Swarm to enrich your brand ontology.`}
                </div>
                <Button
                  variant="secondary"
                  disabled={startingSwarm}
                  onClick={() => {
                    setStartingSwarm(true);
                    void rpc.threads
                      .send({
                        botId,
                        clientNonce: newClientId(),
                        text: "Run the parallel Day-0 Onboarding Agent Swarm across all connected read-only tools (Gmail, Google Drive, PostHog, Notion) using run_subagent, enrich our brand ontology page with concrete citations, and summarize what changed.",
                      })
                      .then(() => navigate(`/app/${botId}`))
                      .catch(() => {
                        setStartingSwarm(false);
                        toast.error(t`Could not send`);
                      });
                  }}
                >
                  {startingSwarm ? t`Starting…` : t`Run Onboarding Swarm`}
                </Button>
              </div>
            ) : null}
          </>
        ) : (
          <p>
            {error ? (
              t`Could not load bots. Reload to try again.`
            ) : (
              <Spinner aria-label={t`Loading…`} />
            )}
          </p>
        )}
      </div>
    </div>
  );
}
