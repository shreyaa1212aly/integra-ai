"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2Icon, MailIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useTRPC } from "@/trpc/client";

export const EmailNotificationPreferencesCard = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const prefsQuery = useQuery(
    trpc.notifications.getEmailPreferences.queryOptions()
  );

  const [enabled, setEnabled] = useState(false);
  const [meetingSummariesEnabled, setMeetingSummariesEnabled] = useState(true);
  const [riskAlertsEnabled, setRiskAlertsEnabled] = useState(true);
  const [upcomingRemindersEnabled, setUpcomingRemindersEnabled] =
    useState(true);
  const [digestOnly, setDigestOnly] = useState(false);

  useEffect(() => {
    if (!prefsQuery.data) return;
    setEnabled(prefsQuery.data.enabled);
    setMeetingSummariesEnabled(prefsQuery.data.meetingSummariesEnabled);
    setRiskAlertsEnabled(prefsQuery.data.riskAlertsEnabled);
    setUpcomingRemindersEnabled(prefsQuery.data.upcomingRemindersEnabled);
    setDigestOnly(prefsQuery.data.digestOnly);
  }, [prefsQuery.data]);

  const updatePrefs = useMutation(
    trpc.notifications.updateEmailPreferences.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries(
          trpc.notifications.getEmailPreferences.queryOptions()
        );
        toast.success("Email notification preferences saved.");
      },
      onError: (error) => toast.error(error.message),
    })
  );

  const disabled =
    prefsQuery.isPending || prefsQuery.isError || updatePrefs.isPending;

  return (
    <Card id="email-notifications">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg">
          <MailIcon className="size-4" aria-hidden="true" />
          Email Notifications
        </CardTitle>
        <CardDescription>
          Opt in to email summaries, high/critical risk alerts, and 15-minute
          upcoming meeting reminders. Raw media links are never sent by email,
          and every message includes a one-click unsubscribe link.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            updatePrefs.mutate({
              enabled,
              meetingSummariesEnabled,
              riskAlertsEnabled,
              upcomingRemindersEnabled,
              digestOnly,
            });
          }}
          className="space-y-4"
        >
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="email-notifications-enabled">
                Enable email notifications
              </Label>
              <p className="text-xs text-muted-foreground">
                Off by default until you opt in.
              </p>
            </div>
            <Switch
              id="email-notifications-enabled"
              checked={enabled}
              onCheckedChange={setEnabled}
              disabled={disabled}
            />
          </div>

          <div className="space-y-3 rounded-lg border p-3 bg-muted/20">
            <div className="flex items-center space-x-2">
              <Checkbox
                id="email-summaries-enabled"
                checked={meetingSummariesEnabled}
                disabled={!enabled || disabled}
                onCheckedChange={(checked) =>
                  setMeetingSummariesEnabled(checked === true)
                }
              />
              <Label
                htmlFor="email-summaries-enabled"
                className="text-sm font-normal cursor-pointer"
              >
                Completed meeting summaries
              </Label>
            </div>

            <div className="flex items-center space-x-2">
              <Checkbox
                id="email-risks-enabled"
                checked={riskAlertsEnabled}
                disabled={!enabled || disabled}
                onCheckedChange={(checked) =>
                  setRiskAlertsEnabled(checked === true)
                }
              />
              <Label
                htmlFor="email-risks-enabled"
                className="text-sm font-normal cursor-pointer"
              >
                High and critical risk alerts
              </Label>
            </div>

            <div className="flex items-center space-x-2">
              <Checkbox
                id="email-reminders-enabled"
                checked={upcomingRemindersEnabled}
                disabled={!enabled || disabled}
                onCheckedChange={(checked) =>
                  setUpcomingRemindersEnabled(checked === true)
                }
              />
              <Label
                htmlFor="email-reminders-enabled"
                className="text-sm font-normal cursor-pointer"
              >
                15-minute upcoming meeting reminders
              </Label>
            </div>

            <div className="flex items-center space-x-2 pt-1 border-t">
              <Checkbox
                id="email-digest-only"
                checked={digestOnly}
                disabled={!enabled || !riskAlertsEnabled || disabled}
                onCheckedChange={(checked) => setDigestOnly(checked === true)}
              />
              <Label
                htmlFor="email-digest-only"
                className="text-sm font-normal cursor-pointer"
              >
                Send risk findings as a single post-meeting digest email
              </Label>
            </div>
          </div>

          {prefsQuery.isError && (
            <p role="alert" className="text-sm text-destructive">
              Email notification preferences could not be loaded.
            </p>
          )}

          <Button type="submit" disabled={disabled}>
            {updatePrefs.isPending && (
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
            )}
            Save Email Preferences
          </Button>
        </form>
      </CardContent>
    </Card>
  );
};
