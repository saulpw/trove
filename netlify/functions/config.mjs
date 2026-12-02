export default async () => Response.json({
  driveKey: process.env.GOOGLE_API_KEY || '',
  googleClientId: process.env.GOOGLE_CLIENT_ID || '',
});
