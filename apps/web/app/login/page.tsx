"use client";
import { useState } from "react";
import { signIn } from "next-auth/react";

export default function Login() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <main className="login">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          const fields = new FormData(e.currentTarget);
          setBusy(true);
          setError("");
          try {
            const result = await signIn("credentials", {
              redirect: false,
              redirectTo: "/",
              email: fields.get("email"),
              password: fields.get("password"),
            });
            if (!result?.ok || result.error || !result.url) {
              setError(
                result?.status === 429
                  ? "Too many attempts. Wait one minute."
                  : "Sign-in failed. Check your email and password.",
              );
            } else {
              window.location.replace("/");
              return;
            }
          } catch {
            setError("Could not sign in. Check your connection and try again.");
          }
          setBusy(false);
        }}
      >
        <div className="row">
          <img src="/fleet.svg" alt="" width="32" />
          <strong>FleetSync</strong>
        </div>
        <header>
          <h1>Dispatcher sign-in</h1>
          <p>Access your fleet and saved simulations.</p>
        </header>
        <label>
          Email
          <input type="email" required name="email" autoComplete="username" />
        </label>
        <label>
          Password
          <input type="password" required name="password" maxLength={256} autoComplete="current-password" />
        </label>
        {error && (
          <p className="alert" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </main>
  );
}
