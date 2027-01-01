"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2Icon, ShieldCheckIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useTRPC } from "@/trpc/client";

export const PiiRedactionPreferencesCard = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const preferenceQuery = useQuery(
    trpc.retention.getPiiRedactionPreference.queryOptions()
  );
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    if (preferenceQuery.data) {
      setEnabled(preferenceQuery.data.enabled);
    }
  }, [preferenceQuery.data]);

  const updatePreference = useMutation(
    trpc.retention.updatePiiRedactionPreference.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries(
          trpc.retention.getPiiRedactionPreference.queryOptions()
        );
        toast.success("PII redaction preference saved.");
      },
      onError: (error) => toast.error(error.message),
    })
  );

  return (
    <Card id="pii-redaction">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg">
          <ShieldCheckIcon className="size-4" aria-hidden="true" />
          PII Redaction
        </CardTitle>
        <CardDescription>
          When enabled, detected personal information is masked in AI prompt
          inputs, transcript exports, and meeting webhook summaries. The
          original transcript is not modified. Redaction is off until you opt
          in.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            updatePreference.mutate({ enabled });
          }}
          className="space-y-4"
        >
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="pii-redaction-enabled">
                Redact PII for this account
              </Label>
              <p className="text-xs text-muted-foreground">
                You can turn this setting off again at any time.
              </p>
            </div>
            <Switch
              id="pii-redaction-enabled"
              checked={enabled}
              onCheckedChange={setEnabled}
              disabled={
                preferenceQuery.isPending ||
                preferenceQuery.isError ||
                updatePreference.isPending
              }
            />
          </div>

          {preferenceQuery.isError && (
            <p role="alert" className="text-sm text-destructive">
              PII redaction preferences could not be loaded. Retry before
              changing this setting.
            </p>
          )}

          <Button
            type="submit"
            disabled={
              preferenceQuery.isPending ||
              preferenceQuery.isError ||
              updatePreference.isPending
            }
          >
            {updatePreference.isPending && (
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
            )}
            Save PII Redaction Preference
          </Button>
        </form>
      </CardContent>
    </Card>
  );
};
