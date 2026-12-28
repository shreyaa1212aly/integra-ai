import { serve } from "inngest/next";
import { inngest } from "@/inngest/client";
import { meetingsProcessing } from "@/inngest/functions";
import { slackNotificationDispatch } from "@/inngest/slack-notifications";

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    meetingsProcessing,
    slackNotificationDispatch,
  ],
});
