"use client";

import { useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertOctagonIcon,
  AlertTriangleIcon,
  CheckIcon,
  ClockIcon,
  PencilIcon,
  RepeatIcon,
  RotateCcwIcon,
  Settings2Icon,
  ShieldAlertIcon,
  Trash2Icon,
  UserCheckIcon,
  UserXIcon,
  XIcon,
} from "lucide-react";

import { useTRPC } from "@/trpc/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

import { MeetingRisk } from "../../types";
import { formatTranscriptTimestamp } from "./format-transcript-timestamp";
import type {
  RiskCategory,
  RiskSeverity,
  RiskStatus,
} from "../../server/risk-detection";

type CategoryFilter = "all" | RiskCategory;
type SeverityFilter = "all" | RiskSeverity;
type StatusFilter = "all" | RiskStatus;

const CATEGORY_LABELS: Record<RiskCategory, string> = {
  blocker: "Blocker",
  delivery_risk: "Delivery risk",
  owner_gap: "Owner gap",
  repeated_concern: "Repeated concern",
};

const SEVERITY_LABELS: Record<RiskSeverity, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  critical: "Critical",
};

const SEVERITY_BADGE_CLASSES: Record<RiskSeverity, string> = {
  critical: "border-red-300 bg-red-50 text-red-800",
  high: "border-orange-300 bg-orange-50 text-orange-800",
  medium: "border-amber-300 bg-amber-50 text-amber-800",
  low: "border-slate-300 bg-slate-50 text-slate-700",
};

const STATUS_LABELS: Record<RiskStatus, string> = {
  open: "Open",
  resolved: "Resolved",
  dismissed: "Dismissed",
};

const CategoryIcon = ({ category }: { category: RiskCategory }) => {
  switch (category) {
    case "blocker":
      return <AlertOctagonIcon className="size-3" aria-hidden="true" />;
    case "delivery_risk":
      return <AlertTriangleIcon className="size-3" aria-hidden="true" />;
    case "owner_gap":
      return <UserXIcon className="size-3" aria-hidden="true" />;
    case "repeated_concern":
      return <RepeatIcon className="size-3" aria-hidden="true" />;
  }
};

export const RiskItemCard = ({
  risk,
  onTimestampClick,
}: {
  risk: MeetingRisk;
  onTimestampClick?: (timestampMs: number) => void;
}) => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [isEditing, setIsEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(risk.title);
  const [draftDescription, setDraftDescription] = useState(
    risk.description ?? ""
  );
  const [draftCategory, setDraftCategory] = useState<RiskCategory>(
    risk.category
  );
  const [draftSeverity, setDraftSeverity] = useState<RiskSeverity>(
    risk.severity
  );
  const [draftOwnerName, setDraftOwnerName] = useState(risk.ownerName ?? "");

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries(
        trpc.meetings.getRisks.queryOptions({ meetingId: risk.meetingId })
      ),
      queryClient.invalidateQueries(trpc.meetings.getRiskAlerts.queryOptions({})),
    ]);
  };

  const updateRisk = useMutation(
    trpc.meetings.updateRisk.mutationOptions({
      onSuccess: async () => {
        setIsEditing(false);
        await invalidate();
      },
      onError: (error) => toast.error(error.message),
    })
  );

  const resolveRisk = useMutation(
    trpc.meetings.resolveRisk.mutationOptions({
      onSuccess: invalidate,
      onError: (error) => toast.error(error.message),
    })
  );

  const removeRisk = useMutation(
    trpc.meetings.removeRisk.mutationOptions({
      onSuccess: invalidate,
      onError: (error) => toast.error(error.message),
    })
  );

  const isPending =
    updateRisk.isPending || resolveRisk.isPending || removeRisk.isPending;
  const ownerLabel = risk.owner?.name ?? risk.ownerName;
  const formattedTs = formatTranscriptTimestamp(risk.sourceTimestampMs);

  return (
    <article className="rounded-lg border bg-white px-4 py-3 flex flex-col gap-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary" className="gap-1">
          <CategoryIcon category={risk.category} />
          {CATEGORY_LABELS[risk.category]}
        </Badge>
        <Badge
          variant="outline"
          className={SEVERITY_BADGE_CLASSES[risk.severity]}
        >
          {SEVERITY_LABELS[risk.severity]} severity
        </Badge>
        <Badge variant="outline">{STATUS_LABELS[risk.status]}</Badge>
        <span className="text-xs text-muted-foreground">
          {Math.round(risk.confidence * 100)}% confidence
        </span>
      </div>

      {isEditing ? (
        <div className="flex flex-col gap-y-2.5">
          <Input
            value={draftTitle}
            onChange={(event) => setDraftTitle(event.target.value)}
            aria-label="Risk title"
            maxLength={240}
          />
          <Textarea
            value={draftDescription}
            onChange={(event) => setDraftDescription(event.target.value)}
            placeholder="Operational context (optional)"
            aria-label="Risk description"
            maxLength={1000}
          />
          <div className="flex flex-wrap gap-2">
            <Select
              value={draftCategory}
              onValueChange={(value) => setDraftCategory(value as RiskCategory)}
            >
              <SelectTrigger className="w-44" aria-label="Risk category">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(CATEGORY_LABELS).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={draftSeverity}
              onValueChange={(value) => setDraftSeverity(value as RiskSeverity)}
            >
              <SelectTrigger className="w-40" aria-label="Risk severity">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(SEVERITY_LABELS).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Input
            value={draftOwnerName}
            onChange={(event) => setDraftOwnerName(event.target.value)}
            placeholder="Owner name (optional)"
            aria-label="Owner name"
            maxLength={120}
          />
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              disabled={isPending || !draftTitle.trim()}
              onClick={() =>
                updateRisk.mutate({
                  id: risk.id,
                  category: draftCategory,
                  severity: draftSeverity,
                  title: draftTitle.trim(),
                  description: draftDescription.trim() || null,
                  ownerName: draftOwnerName.trim() || null,
                })
              }
            >
              Save
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={isPending}
              onClick={() => {
                setDraftTitle(risk.title);
                setDraftDescription(risk.description ?? "");
                setDraftCategory(risk.category);
                setDraftSeverity(risk.severity);
                setDraftOwnerName(risk.ownerName ?? "");
                setIsEditing(false);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="space-y-1">
            <p className="text-sm font-medium">{risk.title}</p>
            {risk.description && (
              <p className="text-sm text-muted-foreground">
                {risk.description}
              </p>
            )}
          </div>

          <blockquote className="border-l-2 pl-3 text-xs text-muted-foreground italic space-y-1">
            <p>&ldquo;{risk.sourceEvidence}&rdquo;</p>
            {formattedTs && (
              <div>
                {onTimestampClick && risk.sourceTimestampMs !== null ? (
                  <button
                    type="button"
                    onClick={() =>
                      onTimestampClick(risk.sourceTimestampMs as number)
                    }
                    className="inline-flex items-center gap-1 not-italic font-medium text-blue-600 underline underline-offset-2 hover:text-blue-800"
                  >
                    <ClockIcon className="size-3" aria-hidden="true" />
                    Source at {formattedTs}
                  </button>
                ) : (
                  <span className="inline-flex items-center gap-1 not-italic">
                    <ClockIcon className="size-3" aria-hidden="true" />
                    Source at {formattedTs}
                  </span>
                )}
              </div>
            )}
          </blockquote>

          <p className="text-xs text-muted-foreground">
            {ownerLabel
              ? `Owner: ${ownerLabel}${risk.owner ? "" : " (not linked to a workspace member)"}`
              : "No owner assigned"}
          </p>

          <div className="flex flex-wrap gap-2">
            {risk.status === "open" ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isPending}
                  onClick={() =>
                    resolveRisk.mutate({ id: risk.id, status: "resolved" })
                  }
                >
                  <CheckIcon className="size-4" aria-hidden="true" />
                  Resolve
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isPending}
                  onClick={() =>
                    resolveRisk.mutate({ id: risk.id, status: "dismissed" })
                  }
                >
                  <XIcon className="size-4" aria-hidden="true" />
                  Dismiss
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isPending}
                onClick={() =>
                  resolveRisk.mutate({ id: risk.id, status: "open" })
                }
              >
                <RotateCcwIcon className="size-4" aria-hidden="true" />
                Reopen
              </Button>
            )}
            {!risk.owner && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isPending}
                onClick={() =>
                  updateRisk.mutate({ id: risk.id, assignToMe: true })
                }
              >
                <UserCheckIcon className="size-4" aria-hidden="true" />
                Assign to me
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={isPending}
              onClick={() => setIsEditing(true)}
            >
              <PencilIcon className="size-4" aria-hidden="true" />
              Edit
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={isPending}
              aria-label="Remove risk finding"
              onClick={() => removeRisk.mutate({ id: risk.id })}
            >
              <Trash2Icon className="size-4" aria-hidden="true" />
            </Button>
          </div>
        </>
      )}
    </article>
  );
};

export const RiskPanel = ({
  meetingId,
  onTimestampClick,
}: {
  meetingId: string;
  onTimestampClick?: (timestampMs: number) => void;
}) => {
  const trpc = useTRPC();
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");

  const { data, isPending, isError } = useQuery(
    trpc.meetings.getRisks.queryOptions({
      meetingId,
      category: categoryFilter === "all" ? undefined : categoryFilter,
      severity: severityFilter === "all" ? undefined : severityFilter,
      status: statusFilter === "all" ? undefined : statusFilter,
    })
  );

  const openCount = (data ?? []).filter((r) => r.status === "open").length;
  const highOrCriticalOpen = (data ?? []).filter(
    (r) =>
      r.status === "open" &&
      (r.severity === "high" || r.severity === "critical")
  ).length;

  return (
    <section className="flex flex-col gap-y-3" aria-label="Risk and blocker panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="flex items-center gap-x-2 font-medium">
            <ShieldAlertIcon className="size-5" aria-hidden="true" />
            Risks &amp; blockers
          </h3>
          {!isPending && !isError && data.length > 0 && (
            <span className="text-xs text-muted-foreground">
              {openCount} open · {highOrCriticalOpen} high/critical
            </span>
          )}
        </div>
        <Button asChild variant="ghost" size="sm">
          <Link href="/settings#risk-alerts">
            <Settings2Icon className="size-4" aria-hidden="true" />
            Alert preferences
          </Link>
        </Button>
      </div>

      <div className="flex flex-wrap gap-2">
        <Select
          value={categoryFilter}
          onValueChange={(value) => setCategoryFilter(value as CategoryFilter)}
        >
          <SelectTrigger className="w-44" aria-label="Filter by risk category">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All categories</SelectItem>
            {Object.entries(CATEGORY_LABELS).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={severityFilter}
          onValueChange={(value) => setSeverityFilter(value as SeverityFilter)}
        >
          <SelectTrigger className="w-40" aria-label="Filter by risk severity">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All severities</SelectItem>
            {Object.entries(SEVERITY_LABELS).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={statusFilter}
          onValueChange={(value) => setStatusFilter(value as StatusFilter)}
        >
          <SelectTrigger className="w-40" aria-label="Filter by risk status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem>
            {Object.entries(STATUS_LABELS).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {isPending ? (
        <Skeleton className="h-24 w-full" />
      ) : isError ? (
        <p className="text-sm text-muted-foreground">
          Risk findings could not be loaded.
        </p>
      ) : data.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No risks or blockers were detected for this meeting.
        </p>
      ) : (
        data.map((risk) => (
          <RiskItemCard
            key={risk.id}
            risk={risk}
            onTimestampClick={onTimestampClick}
          />
        ))
      )}
    </section>
  );
};
