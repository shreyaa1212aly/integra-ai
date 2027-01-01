import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { auth } from "@/lib/auth";
import { getOAuthProviderConfiguration } from "@/lib/oauth-providers";
import { SignInView } from "@/modules/auth/ui/views/sign-in-view";

const Page = async () => {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!!session) {
    redirect("/");
  }
  const { availableProviders } = getOAuthProviderConfiguration(process.env);
  return <SignInView availableProviders={availableProviders} />;
};

export default Page;
