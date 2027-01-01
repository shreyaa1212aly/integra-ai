import { NextRequest } from "next/server";

import {
  handleUnsubscribeGet,
  handleUnsubscribePost,
} from "@/modules/notifications/server/unsubscribe";

export async function POST(req: NextRequest) {
  const token = req.nextUrl.searchParams.get("token");
  return handleUnsubscribePost(token, {
    acceptHeader: req.headers.get("accept"),
  });
}

export async function GET(req: NextRequest) {
  const token = req.nextUrl.searchParams.get("token");
  return handleUnsubscribeGet(token);
}
