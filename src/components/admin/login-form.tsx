"use client";

import { useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function LoginForm({ nextPath }: { nextPath: string }) {
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;

    const password = new FormData(event.currentTarget).get("password");
    setSubmitting(true);
    setError("");

    try {
      const response = await fetch("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });

      if (response.ok) {
        window.location.assign(nextPath);
        return;
      }
      if (response.status === 429) {
        const minutes = Math.max(1, Math.ceil(Number(response.headers.get("Retry-After")) / 60));
        setError(`Too many attempts. Try again in ${minutes} min.`);
      } else {
        const body = await response.json().catch(() => null);
        setError(body?.error ?? "Sign-in failed. Try again.");
      }
    } catch {
      setError("Couldn’t reach albumlog. Try again.");
    }
    setSubmitting(false);
  }

  return (
    <form action="/api/admin/login" method="post" className="mt-7 grid gap-3" onSubmit={submit}>
      <Label htmlFor="password">Owner password</Label>
      <Input
        id="password"
        name="password"
        type="password"
        autoComplete="current-password"
        required
        maxLength={1024}
        aria-invalid={!!error}
        aria-describedby={error ? "login-error" : undefined}
        className="h-11 bg-background text-base"
      />
      {error && <p role="alert" id="login-error" className="text-sm text-destructive">{error}</p>}
      <Button className="mt-1 h-11" disabled={submitting} type="submit">
        {submitting ? "Signing in…" : "Sign in"}
      </Button>
    </form>
  );
}
