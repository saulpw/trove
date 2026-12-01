export default async () => Response.json({
  driveKey: process.env.DRIVE_KEY || '',
  googleClientId: process.env.GOOGLE_CLIENT_ID || '',
});
