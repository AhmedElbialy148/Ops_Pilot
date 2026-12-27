import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Brand } from "@/components/ui/brand";
import { currentAccess } from "@/server/auth/session";
import styles from "../auth.module.css";
import { SignInForm } from "./sign-in-form";

export const metadata: Metadata = { title: "Owner sign in" };

export default async function SignInPage() {
  const access = await currentAccess();
  if (access.state === "active" && access.session.role === "owner") redirect("/overview");
  return (
    <main className={styles.page}>
      <Brand />
      <h1>Owner sign in</h1>
      <SignInForm notice={access.state === "no_access" ? "This account has no access." : undefined} />
      <p>Just looking? <Link href="/">Try the demo</Link>; it needs no account.</p>
    </main>
  );
}
