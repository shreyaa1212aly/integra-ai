"use client";

import { useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellIcon, CheckCheckIcon, Settings2Icon, ShieldAlertIcon, XIcon } from "lucide-react";

import { useTRPC } from "@/trpc/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";

export const RiskAlertsBell = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);

  const alertsQuery = useQuery(trpc.meetings.getRiskAlerts.queryOptions({}));
  const alerts = alertsQuery.data ?? [];

  const invalidate = async () => {
    await queryClient.invalidateQueries(
      trpc.meetings.getRiskAlerts.queryOptions({})
    );
  };

  const acknowledge = useMutation(
    trpc.meetings.acknowledgeRiskAlert.mutationOptions({
      onSuccess: invalidate,
      onError: (error) => toast.error(error.message),
    })
  );

  const acknowledgeAll = useMutation(
    trpc.meetings.acknowledgeAllRiskAlerts.mutationOptions({
      onSuccess: invalidate,
      onError: (error) => toast.error(error.message),
    })
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="relative size-9 shrink-0"
          aria-label={
            alerts.length > 0
              ? `Post-meeting risk alerts (${alerts.length} unread)`
              : "Post-meeting risk alerts"
          }
        >
          <BellIcon className="size-4" aria-hidden="true" />
          {alerts.length > 0 && (
            <span className="absolute -top-1 -right-1 flex min-w-4 h-4 items-center justify-center rounded-full bg-red-600 px-1 text-[10px] font-semibold text-white">
              {alerts.length > 9 ? "9+" : alerts.length}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-0">
        <div className="flex items-center justify-between border-b px-3 py-2.5">
          <div className="flex items-center gap-1.5">
            <ShieldAlertIcon className="size-4" aria-hidden="true" />
            <span className="text-sm font-medium">Post-meeting alerts</span>
          </div>
          {alerts.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={acknowledgeAll.isPending}
              onClick={() => acknowledgeAll.mutate()}
            >
              <CheckCheckIcon className="size-3.5" aria-hidden="true" />
              Mark all read
            </Button>
          )}
        </div>
        <div className="max-h-72 overflow-y-auto divide-y">
          {alertsQuery.isPending ? (
            <p className="p-3 text-xs text-muted-foreground">
              Loading alerts...
            </p>
          ) : alerts.length === 0 ? (
            <p className="p-4 text-xs text-muted-foreground text-center">
              No unread post-meeting risk alerts.
            </p>
          ) : (
            alerts.map((alert) => (
              <div key={alert.id} className="p-3 space-y-1.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <Badge variant="destructive" className="text-[10px] uppercase">
                      {alert.highestSeverity}
                    </Badge>
                    <Link
                      href={`/meetings/${alert.meetingId}?tab=risks`}
                      onClick={() => setOpen(false)}
                      className="text-xs font-medium underline underline-offset-2"
                    >
                      {alert.meetingName}
                    </Link>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-6 shrink-0"
                    aria-label="Dismiss alert"
                    disabled={acknowledge.isPending}
                    onClick={() => acknowledge.mutate({ id: alert.id })}
                  >
                    <XIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">{alert.summary}</p>
              </div>
            ))
          )}
        </div>
        <div className="border-t px-3 py-2 flex justify-end">
          <Button
            asChild
            variant="ghost"
            size="sm"
            className="h-7 text-xs"
            onClick={() => setOpen(false)}
          >
            <Link href="/settings#risk-alerts">
              <Settings2Icon className="size-3.5" aria-hidden="true" />
              Alert preferences
            </Link>
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
};
