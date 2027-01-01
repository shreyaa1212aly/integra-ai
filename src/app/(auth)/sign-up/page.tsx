import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { SignUpView } from "@/modules/auth/ui/views/sign-up-view";
import { auth } from "@/lib/auth";
import { getOAuthProviderConfiguration } from "@/lib/oauth-providers";

const Page = async () => {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!!session) {
    redirect("/");
  }
  const { availableProviders } = getOAuthProviderConfiguration(process.env);
  return <SignUpView availableProviders={availableProviders} />;
};

export default Page;
