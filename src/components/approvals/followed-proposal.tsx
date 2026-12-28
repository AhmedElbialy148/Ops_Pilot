"use client";

import { useState } from "react";
import { isActive, useRun } from "@/components/investigation/use-run";
import type { LoadedRun } from "@/server/evidence/workbench";
import type { Approval } from "@/server/approvals/approval";
import { ProposalCard } from "./proposal-card";

/**
 * A proposal outside its incident's page. Once it is decided, this follows the run until the ticket is there. `early`: the
 * run has not paused for the decision yet, so it is followed until then, which also continues it.
 */
export function FollowedProposal({ approval, early = false }: { approval: Approval; early?: boolean }) {
  const [loaded] = useState((): Parameters<typeof useRun>[0] => {
    const status: LoadedRun["status"] = approval.status === "pending" && !early ? "waiting_approval" : "running";
    const known = { status, partial: false, notices: [], failure: null, findings: [], answer: null, evidence: [], proposal: approval };
    const waiting = status === "waiting_approval";
    return { id: approval.runId, kind: "initial", status, events: [], result: waiting ? known : null, decided: approval.status === "pending" ? null : known };
  });
  const { shown, progress, status, resumed, waiting, ended, goOn, refresh } = useRun(loaded);
  return (
    <ProposalCard
      approval={shown?.proposal ?? approval} ticket={progress.ticket} connection={waiting} ended={ended !== null}
      onDecided={goOn} onOver={refresh} withIncident
      preparing={early && !resumed && isActive(status)}
    />
  );
}
