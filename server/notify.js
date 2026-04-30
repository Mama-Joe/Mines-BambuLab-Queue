const nodemailer = require('nodemailer');

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_APP_PASSWORD,
  },
});

/**
 * Central notification dispatcher.
 *
 * contact: { name, email, phone }
 * type:    'joined' | 'ready'
 * data:    { material, estimatedStart?, printerId?, leaveUrl }
 *
 * SMS-ready: when you add Twilio, check contact.phone here and send via SMS
 * instead of (or in addition to) email.
 */
async function notify(contact, type, data) {
  const { name, email } = contact;

  if (type === 'joined') {
    const startStr = data.estimatedStart
      ? new Date(data.estimatedStart).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
      : 'being calculated';

    await sendEmail(email, "You're in the 3D print queue – Labriola Makerspace", `
      <div style="font-family:sans-serif;max-width:520px;margin:auto;">
        <h2 style="color:#002f6c;">You're in the queue!</h2>
        <p>Hi ${esc(name)},</p>
        <p>You've been added to the Labriola Makerspace 3D print queue.</p>
        <table style="border-collapse:collapse;margin:16px 0;">
          <tr><td style="padding:4px 12px 4px 0;font-weight:bold;">Material:</td><td>${esc(data.material)}</td></tr>
          <tr><td style="padding:4px 12px 4px 0;font-weight:bold;">Est. start:</td><td>${startStr}</td></tr>
        </table>
        <p>We'll send you another email when your printer is ready. Keep an eye on your inbox!</p>
        <p>Changed your mind? <a href="${data.leaveUrl}" style="color:#d2492a;">Leave the queue</a>.</p>
        <hr style="margin-top:32px;border:none;border-top:1px solid #eee;">
        <small style="color:#999;">Labriola Makerspace – 3D Print Queue System</small>
      </div>
    `);
  } else if (type === 'ready') {
    await sendEmail(email, '🖨️ Your printer is ready! – Labriola Makerspace', `
      <div style="font-family:sans-serif;max-width:520px;margin:auto;">
        <h2 style="color:#002f6c;">Your printer is ready!</h2>
        <p>Hi ${esc(name)},</p>
        <p>Head to the makerspace — <strong>Printer #${data.printerId}</strong> (${esc(data.material)}) is ready for you.</p>
        <p style="color:#d2492a;font-weight:bold;">Please arrive within 15 minutes or your spot may be given to the next person.</p>
        <p>No longer need this slot? <a href="${data.leaveUrl}" style="color:#d2492a;">Release it here</a>.</p>
        <hr style="margin-top:32px;border:none;border-top:1px solid #eee;">
        <small style="color:#999;">Labriola Makerspace – 3D Print Queue System</small>
      </div>
    `);
  }
}

async function sendEmail(to, subject, html) {
  await transporter.sendMail({
    from: `"Labriola Makerspace" <${process.env.EMAIL_USER}>`,
    to,
    subject,
    html,
  });
}

// Minimal HTML escape to prevent injected names from breaking email markup
function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

module.exports = { notify };
