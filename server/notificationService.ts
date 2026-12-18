import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { createNotification, db } from './db.ts';

export interface NotificationProviderStatus {
  emailConfigured: boolean;
  emailProvider: 'resend' | 'smtp' | 'none';
  emailFrom: string;
  emailStatusMessage: string;
  smsConfigured: boolean;
  smsProvider: 'twilio' | 'fast2sms' | 'msg91' | 'webhook' | 'none';
  smsFrom: string;
  smsStatusMessage: string;
}

export interface ChannelDispatchResult {
  channel: 'IN_APP' | 'EMAIL' | 'SMS';
  status: 'DELIVERED_IN_APP' | 'SENT' | 'FAILED' | 'NOT_CONFIGURED' | 'SKIPPED';
  provider: string;
  recipient: string;
  messageId: string;
  errorMessage: string;
}

export function formatLongDate(isoDate: string): string {
  const clean = isoDate.trim().slice(0, 10);
  const dt = new Date(`${clean}T00:00:00.000Z`);
  if (Number.isNaN(dt.getTime())) return isoDate;
  return dt.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function resolveSmtpConfig() {
  const smtpUser = (process.env.SMTP_USER || '').trim();
  let smtpPass = (process.env.SMTP_PASS || '').trim();
  let smtpHost = (process.env.SMTP_HOST || '').trim();
  if (!smtpHost && smtpUser.toLowerCase().endsWith('@gmail.com') && smtpPass) {
    smtpHost = 'smtp.gmail.com';
  }
  if (smtpHost === 'smtp.gmail.com' && /^[a-z]{4}(\s+[a-z]{4}){3}$/i.test(smtpPass)) {
    smtpPass = smtpPass.replace(/\s+/g, '');
  }
  const smtpPort = Number(process.env.SMTP_PORT || 587);
  const smtpFrom = (process.env.SMTP_FROM || process.env.EMAIL_FROM || smtpUser || '').trim();
  return {
    smtpHost,
    smtpPort: Number.isFinite(smtpPort) ? smtpPort : 587,
    smtpUser,
    smtpPass,
    smtpFrom,
  };
}

function resolveSmsConfig() {
  const providerHint = (process.env.SMS_PROVIDER || '').trim().toLowerCase();
  const genericKey = (process.env.SMS_API_KEY || '').trim();
  const genericSecret = (process.env.SMS_API_SECRET || '').trim();
  const genericSender = (process.env.SMS_SENDER_ID || '').trim();
  const dltTemplateId = (process.env.SMS_DLT_TEMPLATE_ID || process.env.MSG91_TEMPLATE_ID || '').trim();
  const entityId = (process.env.SMS_ENTITY_ID || '').trim();

  const twilioSid = (process.env.TWILIO_ACCOUNT_SID || (providerHint === 'twilio' ? genericKey : '')).trim();
  const twilioToken = (process.env.TWILIO_AUTH_TOKEN || (providerHint === 'twilio' ? genericSecret : '')).trim();
  const twilioFrom = (process.env.TWILIO_FROM_NUMBER || (providerHint === 'twilio' ? genericSender : '')).trim();

  const fast2SmsKey = (process.env.FAST2SMS_API_KEY || (providerHint === 'fast2sms' ? genericKey : '')).trim();
  const fast2SmsRoute = (process.env.FAST2SMS_ROUTE || '').trim().toLowerCase();

  const msg91Key = (providerHint === 'msg91' ? genericKey : (process.env.MSG91_AUTH_KEY || '')).trim();
  const smsWebhookUrl = (process.env.SMS_WEBHOOK_URL || '').trim();
  const smsWebhookToken = (process.env.SMS_WEBHOOK_TOKEN || (providerHint === 'webhook' ? genericSecret || genericKey : '')).trim();

  return {
    providerHint,
    genericSender,
    dltTemplateId,
    entityId,
    twilioSid,
    twilioToken,
    twilioFrom,
    fast2SmsKey,
    fast2SmsRoute,
    msg91Key,
    smsWebhookUrl,
    smsWebhookToken,
  };
}

export function getNotificationProviderStatus(): NotificationProviderStatus {
  const resendKey = (process.env.RESEND_API_KEY || '').trim();
  const { smtpHost, smtpUser, smtpPass, smtpFrom } = resolveSmtpConfig();
  const smsCfg = resolveSmsConfig();

  let emailConfigured = false;
  let emailProvider: 'resend' | 'smtp' | 'none' = 'none';
  let emailStatusMessage =
    'Email service is not configured. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, and SMTP_FROM (or RESEND_API_KEY) in environment Secrets to send real email OTPs.';

  if (smtpHost && smtpUser && smtpPass) {
    emailConfigured = true;
    emailProvider = 'smtp';
    emailStatusMessage = `SMTP relay configured (${smtpHost} from ${smtpFrom}).`;
  } else if (resendKey) {
    emailConfigured = true;
    emailProvider = 'resend';
    emailStatusMessage = smtpFrom
      ? `Resend API configured (from ${smtpFrom}).`
      : 'Resend API configured.';
  }

  let smsConfigured = false;
  let smsProvider: 'twilio' | 'fast2sms' | 'msg91' | 'webhook' | 'none' = 'none';
  let smsFrom = '';
  let smsStatusMessage =
    'SMS service is not configured. Set SMS_PROVIDER, SMS_API_KEY, SMS_API_SECRET, and SMS_SENDER_ID (or TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN + TWILIO_FROM_NUMBER / FAST2SMS_API_KEY) in environment Secrets to send real SMS OTPs.';

  if (smsCfg.providerHint === 'twilio') {
    if (smsCfg.twilioSid && smsCfg.twilioToken && smsCfg.twilioFrom) {
      smsConfigured = true;
      smsProvider = 'twilio';
      smsFrom = smsCfg.twilioFrom;
      smsStatusMessage = `Twilio SMS configured (sender ${smsCfg.twilioFrom}).`;
    } else {
      smsStatusMessage =
        'Twilio SMS is selected (SMS_PROVIDER=twilio) but credentials are incomplete. Set TWILIO_ACCOUNT_SID/SMS_API_KEY, TWILIO_AUTH_TOKEN/SMS_API_SECRET, and TWILIO_FROM_NUMBER/SMS_SENDER_ID.';
    }
  } else if (smsCfg.providerHint === 'fast2sms') {
    if (smsCfg.fast2SmsKey) {
      smsConfigured = true;
      smsProvider = 'fast2sms';
      smsFrom = smsCfg.genericSender || 'FAST2SMS';
      smsStatusMessage = 'Fast2SMS gateway configured.';
    } else {
      smsStatusMessage = 'Fast2SMS is selected (SMS_PROVIDER=fast2sms) but FAST2SMS_API_KEY / SMS_API_KEY is missing.';
    }
  } else if (smsCfg.providerHint === 'msg91') {
    if (smsCfg.msg91Key && smsCfg.genericSender) {
      smsConfigured = true;
      smsProvider = 'msg91';
      smsFrom = smsCfg.genericSender;
      smsStatusMessage = `MSG91 gateway configured (sender ${smsCfg.genericSender}).`;
    } else {
      smsStatusMessage = 'MSG91 is selected (SMS_PROVIDER=msg91) but SMS_API_KEY, SMS_SENDER_ID, or SMS_DLT_TEMPLATE_ID is missing.';
    }
  } else if (smsCfg.providerHint === 'webhook') {
    if (smsCfg.smsWebhookUrl) {
      smsConfigured = true;
      smsProvider = 'webhook';
      smsFrom = smsCfg.genericSender || 'WEBHOOK';
      smsStatusMessage = 'Custom SMS webhook gateway configured.';
    } else {
      smsStatusMessage = 'SMS webhook is selected (SMS_PROVIDER=webhook) but SMS_WEBHOOK_URL is missing.';
    }
  } else if (smsCfg.twilioSid && smsCfg.twilioToken && smsCfg.twilioFrom) {
    smsConfigured = true;
    smsProvider = 'twilio';
    smsFrom = smsCfg.twilioFrom;
    smsStatusMessage = `Twilio SMS configured (sender ${smsCfg.twilioFrom}).`;
  } else if (smsCfg.fast2SmsKey) {
    smsConfigured = true;
    smsProvider = 'fast2sms';
    smsFrom = smsCfg.genericSender || 'FAST2SMS';
    smsStatusMessage = 'Fast2SMS gateway configured.';
  } else if (smsCfg.smsWebhookUrl) {
    smsConfigured = true;
    smsProvider = 'webhook';
    smsFrom = smsCfg.genericSender || 'WEBHOOK';
    smsStatusMessage = 'Custom SMS webhook gateway configured.';
  }

  return {
    emailConfigured,
    emailProvider,
    emailFrom: smtpFrom || 'noreply@fintrust.local',
    emailStatusMessage,
    smsConfigured,
    smsProvider,
    smsFrom,
    smsStatusMessage,
  };
}

function logDeliveryAttempt(params: {
  notificationId?: string | null;
  userId: string;
  loanId?: string | null;
  scheduleId?: string | null;
  receiptId?: string | null;
  triggerType: string;
  result: ChannelDispatchResult;
  payloadSummary: string;
}) {
  const id = `DLV-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO notification_delivery_logs (
      id, notification_id, user_id, loan_id, schedule_id, receipt_id,
      trigger_type, channel, recipient, provider, status, provider_message_id,
      error_message, payload_summary, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    params.notificationId ?? null,
    params.userId,
    params.loanId ?? null,
    params.scheduleId ?? null,
    params.receiptId ?? null,
    params.triggerType,
    params.result.channel,
    params.result.recipient,
    params.result.provider,
    params.result.status,
    params.result.messageId,
    params.result.errorMessage,
    params.payloadSummary.slice(0, 500),
    now
  );
  return id;
}

export async function sendEmailViaConfiguredProvider(params: {
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachment?: { filename: string; content: Buffer; contentType?: string } | null;
}): Promise<ChannelDispatchResult> {
  const status = getNotificationProviderStatus();
  const recipient = params.to.trim();

  if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    return {
      channel: 'EMAIL',
      status: 'FAILED',
      provider: status.emailProvider,
      recipient,
      messageId: '',
      errorMessage: 'Valid recipient email address is missing on borrower profile.',
    };
  }

  // Never attempt to route synthetic .demo addresses over external SMTP
  if (recipient.toLowerCase().endsWith('.demo')) {
    return {
      channel: 'EMAIL',
      status: 'FAILED',
      provider: status.emailProvider,
      recipient,
      messageId: '',
      errorMessage:
        'Synthetic .demo email addresses cannot receive real emails. Register or sign in using a real email address.',
    };
  }

  if (!status.emailConfigured) {
    return {
      channel: 'EMAIL',
      status: 'NOT_CONFIGURED',
      provider: 'none',
      recipient,
      messageId: '',
      errorMessage: status.emailStatusMessage,
    };
  }

  if (status.emailProvider === 'resend') {
    const apiKey = process.env.RESEND_API_KEY!.trim();
    const from = (process.env.SMTP_FROM || process.env.EMAIL_FROM || 'FinTrust <onboarding@resend.dev>').trim();
    try {
      const bodyPayload: Record<string, unknown> = {
        from,
        to: [recipient],
        subject: params.subject,
        text: params.text,
      };
      if (params.html) bodyPayload.html = params.html;
      if (params.attachment) {
        bodyPayload.attachments = [
          {
            filename: params.attachment.filename,
            content: params.attachment.content.toString('base64'),
          },
        ];
      }
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyPayload),
      });
      const json = (await res.json().catch(() => ({}))) as any;
      if (!res.ok || !json.id) {
        return {
          channel: 'EMAIL',
          status: 'FAILED',
          provider: 'resend',
          recipient,
          messageId: '',
          errorMessage: json?.message || `Resend returned HTTP ${res.status}`,
        };
      }
      return {
        channel: 'EMAIL',
        status: 'SENT',
        provider: 'resend',
        recipient,
        messageId: String(json.id),
        errorMessage: '',
      };
    } catch (err: any) {
      return {
        channel: 'EMAIL',
        status: 'FAILED',
        provider: 'resend',
        recipient,
        messageId: '',
        errorMessage: err?.message || 'Resend email request failed.',
      };
    }
  }

  // SMTP via nodemailer
  try {
    const { smtpHost, smtpPort, smtpUser, smtpPass, smtpFrom } = resolveSmtpConfig();
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpPort === 465,
      auth: {
        user: smtpUser,
        pass: smtpPass,
      },
    });
    const info = await transporter.sendMail({
      from: smtpFrom || smtpUser,
      to: recipient,
      subject: params.subject,
      text: params.text,
      html: params.html,
      attachments: params.attachment
        ? [
            {
              filename: params.attachment.filename,
              content: params.attachment.content,
              contentType: params.attachment.contentType || 'application/pdf',
            },
          ]
        : undefined,
    });
    return {
      channel: 'EMAIL',
      status: 'SENT',
      provider: 'smtp',
      recipient,
      messageId: String(info.messageId || 'smtp-accepted'),
      errorMessage: '',
    };
  } catch (err: any) {
    return {
      channel: 'EMAIL',
      status: 'FAILED',
      provider: 'smtp',
      recipient,
      messageId: '',
      errorMessage: err?.message || 'SMTP delivery failed.',
    };
  }
}

export async function sendSmsViaConfiguredProvider(params: {
  to: string;
  body: string;
  otpCodeForTemplate?: string;
}): Promise<ChannelDispatchResult> {
  const status = getNotificationProviderStatus();
  const smsCfg = resolveSmsConfig();
  const normalizedPhone = params.to.replace(/[\s()-]/g, '').trim();

  if (!normalizedPhone || normalizedPhone.length < 8) {
    return {
      channel: 'SMS',
      status: 'FAILED',
      provider: status.smsProvider,
      recipient: normalizedPhone || 'missing',
      messageId: '',
      errorMessage: 'Mobile number is missing or invalid for SMS delivery.',
    };
  }

  if (!status.smsConfigured) {
    return {
      channel: 'SMS',
      status: 'NOT_CONFIGURED',
      provider: 'none',
      recipient: normalizedPhone,
      messageId: '',
      errorMessage: status.smsStatusMessage,
    };
  }

  if (status.smsProvider === 'twilio') {
    const sid = smsCfg.twilioSid;
    const token = smsCfg.twilioToken;
    const from = smsCfg.twilioFrom;

    try {
      const form = new URLSearchParams({
        To: normalizedPhone,
        From: from,
        Body: params.body,
      });
      const auth = Buffer.from(`${sid}:${token}`).toString('base64');
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      });
      const json = (await res.json().catch(() => ({}))) as any;
      if (!res.ok || !json.sid) {
        return {
          channel: 'SMS',
          status: 'FAILED',
          provider: 'twilio',
          recipient: normalizedPhone,
          messageId: '',
          errorMessage: json?.message || `Twilio returned HTTP ${res.status}`,
        };
      }
      return {
        channel: 'SMS',
        status: 'SENT',
        provider: 'twilio',
        recipient: normalizedPhone,
        messageId: String(json.sid),
        errorMessage: '',
      };
    } catch (err: any) {
      return {
        channel: 'SMS',
        status: 'FAILED',
        provider: 'twilio',
        recipient: normalizedPhone,
        messageId: '',
        errorMessage: err?.message || 'Twilio SMS request failed.',
      };
    }
  }

  if (status.smsProvider === 'fast2sms') {
    const apiKey = smsCfg.fast2SmsKey;
    const digitsOnly = normalizedPhone.replace(/\D/g, '');
    const tenDigit = digitsOnly.length > 10 && digitsOnly.startsWith('91') ? digitsOnly.slice(-10) : digitsOnly;
    try {
      let payload: Record<string, unknown>;
      if (smsCfg.dltTemplateId && smsCfg.genericSender && params.otpCodeForTemplate) {
        payload = {
          route: 'dlt',
          sender_id: smsCfg.genericSender,
          message: smsCfg.dltTemplateId,
          variables_values: params.otpCodeForTemplate,
          flash: 0,
          numbers: tenDigit,
          ...(smsCfg.entityId ? { entity_id: smsCfg.entityId } : {}),
        };
      } else if (smsCfg.fast2SmsRoute === 'otp' && params.otpCodeForTemplate) {
        payload = {
          route: 'otp',
          variables_values: params.otpCodeForTemplate,
          flash: 0,
          numbers: tenDigit,
        };
      } else {
        payload = {
          route: 'q',
          message: params.body,
          language: 'english',
          flash: 0,
          numbers: tenDigit,
        };
      }

      const res = await fetch('https://www.fast2sms.com/dev/bulkV2', {
        method: 'POST',
        headers: {
          authorization: apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as any;
      if (!res.ok || json?.return === false) {
        return {
          channel: 'SMS',
          status: 'FAILED',
          provider: 'fast2sms',
          recipient: normalizedPhone,
          messageId: '',
          errorMessage: json?.message?.[0] || json?.message || `Fast2SMS returned HTTP ${res.status}`,
        };
      }
      return {
        channel: 'SMS',
        status: 'SENT',
        provider: 'fast2sms',
        recipient: normalizedPhone,
        messageId: String(json?.request_id || 'fast2sms-accepted'),
        errorMessage: '',
      };
    } catch (err: any) {
      return {
        channel: 'SMS',
        status: 'FAILED',
        provider: 'fast2sms',
        recipient: normalizedPhone,
        messageId: '',
        errorMessage: err?.message || 'Fast2SMS request failed.',
      };
    }
  }

  if (status.smsProvider === 'msg91') {
    const digitsOnly = normalizedPhone.replace(/\D/g, '');
    try {
      const endpoint =
        smsCfg.dltTemplateId && params.otpCodeForTemplate
          ? 'https://control.msg91.com/api/v5/otp'
          : 'https://control.msg91.com/api/v5/flow/';
      const payload =
        smsCfg.dltTemplateId && params.otpCodeForTemplate
          ? {
              template_id: smsCfg.dltTemplateId,
              mobile: digitsOnly,
              otp: params.otpCodeForTemplate,
              sender: smsCfg.genericSender,
            }
          : {
              template_id: smsCfg.dltTemplateId,
              sender: smsCfg.genericSender,
              recipients: [{ mobiles: digitsOnly, message: params.body }],
            };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          authkey: smsCfg.msg91Key,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as any;
      if (!res.ok || json?.type === 'error') {
        return {
          channel: 'SMS',
          status: 'FAILED',
          provider: 'msg91',
          recipient: normalizedPhone,
          messageId: '',
          errorMessage: json?.message || `MSG91 returned HTTP ${res.status}`,
        };
      }
      return {
        channel: 'SMS',
        status: 'SENT',
        provider: 'msg91',
        recipient: normalizedPhone,
        messageId: String(json?.request_id || 'msg91-accepted'),
        errorMessage: '',
      };
    } catch (err: any) {
      return {
        channel: 'SMS',
        status: 'FAILED',
        provider: 'msg91',
        recipient: normalizedPhone,
        messageId: '',
        errorMessage: err?.message || 'MSG91 SMS request failed.',
      };
    }
  }

  // Custom SMS Webhook
  try {
    const webhookUrl = smsCfg.smsWebhookUrl;
    const webhookToken = smsCfg.smsWebhookToken;
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(webhookToken ? { Authorization: `Bearer ${webhookToken}` } : {}),
        ...(smsCfg.genericSender ? { 'X-SMS-Sender': smsCfg.genericSender } : {}),
      },
      body: JSON.stringify({
        to: normalizedPhone,
        senderId: smsCfg.genericSender || undefined,
        message: params.body,
      }),
    });
    const json = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) {
      return {
        channel: 'SMS',
        status: 'FAILED',
        provider: 'webhook',
        recipient: normalizedPhone,
        messageId: '',
        errorMessage: json?.error || json?.message || `SMS webhook returned HTTP ${res.status}`,
      };
    }
    return {
      channel: 'SMS',
      status: 'SENT',
      provider: 'webhook',
      recipient: normalizedPhone,
      messageId: String(json?.id || json?.messageId || 'webhook-accepted'),
      errorMessage: '',
    };
  } catch (err: any) {
    return {
      channel: 'SMS',
      status: 'FAILED',
      provider: 'webhook',
      recipient: normalizedPhone,
      messageId: '',
      errorMessage: err?.message || 'SMS webhook request failed.',
    };
  }
}

function getBorrowerContact(userId: string): { email: string; mobileNumber: string; fullName: string } {
  const user = db.prepare('SELECT email, full_name FROM users WHERE id = ?').get(userId) as any;
  const profile = db.prepare('SELECT email, mobile_number, full_name FROM user_profiles WHERE user_id = ?').get(userId) as any;
  return {
    email: (profile?.email || user?.email || '').trim(),
    mobileNumber: (profile?.mobile_number || '').trim(),
    fullName: (profile?.full_name || user?.full_name || 'Borrower').trim(),
  };
}

export async function dispatchMultiChannelNotification(params: {
  userId: string;
  loanId?: string | null;
  scheduleId?: string | null;
  receiptId?: string | null;
  triggerType:
    | 'REMINDER_3DAY'
    | 'OVERDUE'
    | 'PAYMENT_CONFIRMATION'
    | 'RECEIPT'
    | 'SCHEDULE_UPDATED'
    | 'LOAN_APPROVED'
    | 'LOAN_REJECTED'
    | 'LOAN_DISBURSED'
    | 'REPAYMENT_FAILED'
    | 'PAYMENT_REFUNDED'
    | 'PAYMENT_REVERSED'
    | 'RISK_ADVISORY'
    | 'OTP_VERIFICATION';
  title: string;
  message: string;
  html?: string;
  smsBody: string;
  emailSubject: string;
  type?: 'info' | 'success' | 'warning' | 'error';
  repaymentAmount?: number | null;
  dueDate?: string | null;
  notificationDate?: string | null;
  dedupeKey?: string | null;
  channels?: { inApp?: boolean; email?: boolean; sms?: boolean };
  attachment?: { filename: string; content: Buffer; contentType?: string } | null;
}): Promise<{
  notificationId: string | null;
  deliveries: ChannelDispatchResult[];
}> {
  const useInApp = params.channels?.inApp !== false;
  const useEmail = params.channels?.email !== false;
  const useSms = params.channels?.sms !== false;
  const contact = getBorrowerContact(params.userId);
  const deliveries: ChannelDispatchResult[] = [];

  let notificationId: string | null = null;
  if (useInApp) {
    notificationId = createNotification(params.userId, params.title, params.message, params.type || 'info', {
      loanId: params.loanId,
      scheduleId: params.scheduleId,
      repaymentAmount: params.repaymentAmount,
      dueDate: params.dueDate,
      notificationDate: params.notificationDate,
      dedupeKey: params.dedupeKey,
    });
    const inAppResult: ChannelDispatchResult = {
      channel: 'IN_APP',
      status: 'DELIVERED_IN_APP',
      provider: 'fintrust-in-app',
      recipient: params.userId,
      messageId: notificationId,
      errorMessage: '',
    };
    deliveries.push(inAppResult);
    logDeliveryAttempt({
      notificationId,
      userId: params.userId,
      loanId: params.loanId,
      scheduleId: params.scheduleId,
      receiptId: params.receiptId,
      triggerType: params.triggerType,
      result: inAppResult,
      payloadSummary: `${params.title}: ${params.message}`,
    });
  }

  if (useEmail) {
    const emailResult = await sendEmailViaConfiguredProvider({
      to: contact.email,
      subject: params.emailSubject,
      text: params.message,
      html: params.html,
      attachment: params.attachment,
    });
    deliveries.push(emailResult);
    logDeliveryAttempt({
      notificationId,
      userId: params.userId,
      loanId: params.loanId,
      scheduleId: params.scheduleId,
      receiptId: params.receiptId,
      triggerType: params.triggerType,
      result: emailResult,
      payloadSummary: params.emailSubject,
    });
  }

  if (useSms) {
    const smsResult = await sendSmsViaConfiguredProvider({
      to: contact.mobileNumber,
      body: params.smsBody,
    });
    deliveries.push(smsResult);
    logDeliveryAttempt({
      notificationId,
      userId: params.userId,
      loanId: params.loanId,
      scheduleId: params.scheduleId,
      receiptId: params.receiptId,
      triggerType: params.triggerType,
      result: smsResult,
      payloadSummary:
        params.triggerType === 'OTP_VERIFICATION' ? 'OTP verification SMS dispatched (redacted)' : params.smsBody,
    });
  }

  if (notificationId) {
    const summary = deliveries
      .map((d) => `${d.channel}:${d.status}`)
      .join(' | ');
    db.prepare('UPDATE notifications SET channel_summary = ? WHERE id = ?').run(summary, notificationId);
  }

  return { notificationId, deliveries };
}

/**
 * Checks all unpaid scheduled installments in `repayment_schedules`:
 * - Marks past-due unpaid installments as 'Overdue' and sends an overdue notification (once per due_date).
 * - Sends the exact 3-day reminder when today >= reminder_date and due_date >= today (once per due_date).
 * - Strictly skips any 'Paid' or 'Cancelled' installments or loans with 0 outstanding balance.
 */
export async function processDueRepaymentNotifications(referenceDateIso?: string): Promise<{
  checkedSchedules: number;
  remindersTriggered: number;
  overdueTriggered: number;
  skippedPaid: number;
  details: Array<{ scheduleId: string; loanId: string; action: string; deliveries: ChannelDispatchResult[] }>;
}> {
  const today = (referenceDateIso || new Date().toISOString()).slice(0, 10);
  const now = new Date().toISOString();

  const schedules = db
    .prepare(
      `SELECT s.*, l.status as loan_status, l.outstanding_balance
       FROM repayment_schedules s
       JOIN loans l ON s.loan_id = l.id
       WHERE s.status IN ('Upcoming', 'Pending', 'Overdue')`
    )
    .all() as any[];

  let remindersTriggered = 0;
  let overdueTriggered = 0;
  let skippedPaid = 0;
  const details: Array<{ scheduleId: string; loanId: string; action: string; deliveries: ChannelDispatchResult[] }> = [];

  for (const s of schedules) {
    if (s.loan_status === 'Repaid' || Number(s.outstanding_balance) <= 0) {
      db.prepare(`UPDATE repayment_schedules SET status = 'Paid', updated_at = ? WHERE id = ?`).run(now, s.id);
      skippedPaid += 1;
      continue;
    }

    const amountFormatted = Math.round(Number(s.amount)).toLocaleString('en-IN');
    const dueLong = formatLongDate(s.due_date);

    // 1. Check overdue (due_date < today)
    if (s.due_date < today) {
      if (s.status !== 'Overdue') {
        db.prepare(`UPDATE repayment_schedules SET status = 'Overdue', updated_at = ? WHERE id = ?`).run(now, s.id);
      }
      if (s.overdue_sent_for_due_date !== s.due_date) {
        const msg = `Overdue Alert: Your loan repayment of ₹${amountFormatted} for ${s.loan_id} was due on ${dueLong} and is now overdue. Please pay immediately to maintain your FinTrust credit standing.`;
        const res = await dispatchMultiChannelNotification({
          userId: s.borrower_id,
          loanId: s.loan_id,
          scheduleId: s.id,
          triggerType: 'OVERDUE',
          title: `Overdue Repayment Alert (${s.loan_id})`,
          message: msg,
          emailSubject: `FinTrust Overdue Loan Repayment Alert – ${s.loan_id}`,
          smsBody: `FinTrust Overdue: INR ${amountFormatted} for ${s.loan_id} was due ${s.due_date}. Please pay immediately.`,
          type: 'error',
          repaymentAmount: Number(s.amount),
          dueDate: s.due_date,
          notificationDate: today,
          dedupeKey: `OVERDUE:${s.id}:${s.due_date}`,
        });
        db.prepare(`UPDATE repayment_schedules SET overdue_sent_for_due_date = ?, updated_at = ? WHERE id = ?`).run(
          s.due_date,
          now,
          s.id
        );
        overdueTriggered += 1;
        details.push({ scheduleId: s.id, loanId: s.loan_id, action: 'OVERDUE', deliveries: res.deliveries });
      }
      continue;
    }

    // 2. Check 3-day reminder (today >= reminder_date && due_date >= today)
    if (today >= s.reminder_date && s.reminder_sent_for_due_date !== s.due_date) {
      const reminderMessage = `Dear Borrower, your loan repayment of ₹${amountFormatted} is due on ${dueLong}. Please complete your payment before the due date. Thank you.`;
      const res = await dispatchMultiChannelNotification({
        userId: s.borrower_id,
        loanId: s.loan_id,
        scheduleId: s.id,
        triggerType: 'REMINDER_3DAY',
        title: `Repayment Reminder – Due ${dueLong}`,
        message: reminderMessage,
        emailSubject: `FinTrust Repayment Reminder (${s.loan_id}) – Due ${dueLong}`,
        smsBody: `FinTrust Reminder: INR ${amountFormatted} for ${s.loan_id} is due on ${dueLong}. Pay before due date.`,
        type: 'warning',
        repaymentAmount: Number(s.amount),
        dueDate: s.due_date,
        notificationDate: s.reminder_date,
        dedupeKey: `REMINDER_3DAY:${s.id}:${s.due_date}`,
      });
      db.prepare(`UPDATE repayment_schedules SET reminder_sent_for_due_date = ?, updated_at = ? WHERE id = ?`).run(
        s.due_date,
        now,
        s.id
      );
      remindersTriggered += 1;
      details.push({ scheduleId: s.id, loanId: s.loan_id, action: 'REMINDER_3DAY', deliveries: res.deliveries });
    }
  }

  return {
    checkedSchedules: schedules.length,
    remindersTriggered,
    overdueTriggered,
    skippedPaid,
    details,
  };
}
