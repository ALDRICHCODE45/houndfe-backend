/**
 * D23 — password reset email. Only the generated link enters the template;
 * the token alphabet is base64url + '.', and the base URL comes from the
 * validated APP_WEB_URL. Both are HTML-escaped anyway.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function passwordResetTemplate(link: string): {
  subject: string;
  html: string;
} {
  const href = escapeHtml(link);
  return {
    subject: 'Restablece tu contraseña de Houndfe',
    html: `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
</head>
<body style="margin: 0; padding: 0; background-color: #f5f4f7; color: #443d4e; font-family: 'Trebuchet MS', Arial, sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse; background-color: #f5f4f7;">
    <tbody>
      <tr>
        <td align="center" style="padding: 24px 12px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; max-width: 600px; border: 1px solid #eceaf0; border-radius: 14px; background-color: #ffffff;">
            <tbody>
              <tr>
                <td style="padding: 24px 20px; border-bottom: 1px solid #eceaf0;">
                  <p style="margin: 0; color: #2c2434; font-size: 20px; line-height: 28px; font-weight: 700;">Houndfe</p>
                </td>
              </tr>
              <tr>
                <td style="padding: 28px 20px;">
                  <h1 style="margin: 0 0 16px; color: #2c2434; font-size: 24px; line-height: 32px; font-weight: 700;">Restablece tu contraseña</h1>
                  <p style="margin: 0 0 24px; color: #443d4e; font-size: 16px; line-height: 24px;">Recibimos una solicitud para cambiar la contraseña de tu cuenta. Pulsa el botón para elegir una nueva.</p>
                  <p style="margin: 0 0 24px;"><a href="${href}" style="display: inline-block; padding: 12px 20px; border-radius: 10px; background-color: #2c2434; color: #ffffff; font-size: 16px; line-height: 24px; font-weight: 700; text-decoration: none;">Elegir nueva contraseña</a></p>
                  <p style="margin: 0 0 8px; color: #443d4e; font-size: 14px; line-height: 22px;">El enlace vence en 30 minutos y solo funciona una vez.</p>
                  <p style="margin: 0; color: #6b6475; font-size: 13px; line-height: 20px; word-break: break-all;">${href}</p>
                </td>
              </tr>
              <tr>
                <td style="padding: 20px; border-top: 1px solid #eceaf0;">
                  <p style="margin: 0; color: #443d4e; font-size: 14px; line-height: 22px;">Si no lo solicitaste, ignora este correo: tu contraseña no cambia.</p>
                </td>
              </tr>
            </tbody>
          </table>
        </td>
      </tr>
    </tbody>
  </table>
</body>
</html>`,
  };
}
