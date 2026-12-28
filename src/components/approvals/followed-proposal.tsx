"use client";

import { useState } from "react";
import { useRun } from "@/components/investigation/use-run";
import type { LoadedRun } from "@/server/evidence/workbench";
import type { Approval } from "@/server/approvals/approval";
import { ProposalCard } from "./proposal-card";

/** A proposal outside its incident's page. Once it is decided, this follows the run until the ticket is there. */
export function FollowedProposal({ approval }: { approval: Approval }) {
  const [loaded] = useState((): Parameters<typeof useRun>[0] => {
    const status: LoadedRun["status"] = approval.status === "pending" ? "waiting_approval" : "running";
    const known = { status, partial: false, notices: [], failure: null, findings: [], answer: null, evidence: [], proposal: approval };
    const waiting = status === "waiting_approval";
    return { id: approval.runId, kind: "initial", status, events: [], result: waiting ? known : null, decided: waiting ? null : known };
  });
  const { shown, progress, waiting, ended, goOn, refresh } = useRun(loaded);
  return (
    <ProposalCard
      approval={shown?.proposal ?? approval} ticket={progress.ticket} connection={waiting} ended={ended !== null}
      onDecided={goOn} onOver={refresh} withIncident
    />
  );
}
