import nodemailer from 'nodemailer';

// In dev: SMTP_HOST is blank → logs reset link to console instead of sending
const transporter = nodemailer.createTransport(
  process.env.SMTP_HOST
    ? {
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS,
        },
      }
    : { jsonTransport: true },
);

export async function sendPasswordResetEmail(
  toEmail: string,
  token: string,
): Promise<void> {
  const resetUrl = `${process.env.APP_URL}/reset-password?token=${token}`;

  if (!process.env.SMTP_HOST) {
    console.log(`[email stub] Reset link for ${toEmail} → ${resetUrl}`);
    return;
  }

  await transporter.sendMail({
    from: process.env.SMTP_FROM || 'noreply@whatthetech.app',
    to: toEmail,
    subject: 'Reset your What the Tech password',
    html: `
      <p>You requested a password reset for your What the Tech account.</p>
      <p><a href="${resetUrl}">Click here to reset your password</a></p>
      <p>This link expires in 1 hour. If you didn't request this, you can safely ignore this email.</p>
    `,
  });
}
