import type { RuntimeEnv } from "./env";

export interface SendMailInput {
  to: string;
  subject: string;
  text: string;
  previewUrl?: string;
}

export interface SendMailResult {
  delivered: boolean;
  mode: "webhook" | "dev-log";
  devPreviewUrl?: string;
}

export async function sendEmail(env: RuntimeEnv, input: SendMailInput): Promise<SendMailResult> {
  if (env.MAIL_MODE !== "dev-log" && env.MAIL_PROVIDER_URL && env.MAIL_API_KEY) {
    const res = await fetch(env.MAIL_PROVIDER_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.MAIL_API_KEY}`,
      },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: input.to,
        subject: input.subject,
        text: input.text,
      }),
    });
    if (!res.ok) {
      console.error(
        JSON.stringify({
          event: "mail_send_failed",
          status: res.status,
          toDomain: input.to.split("@")[1] ?? "",
        }),
      );
      return { delivered: false, mode: "webhook" };
    }
    return { delivered: true, mode: "webhook" };
  }

  console.log(
    JSON.stringify({
      event: "mail_dev_log",
      to: input.to,
      subject: input.subject,
      previewUrl: input.previewUrl,
    }),
  );

  return {
    delivered: true,
    mode: "dev-log",
    devPreviewUrl: input.previewUrl,
  };
}
