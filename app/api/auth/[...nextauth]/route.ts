import NextAuth, { AuthOptions } from "next-auth";
import DiscordProvider from "next-auth/providers/discord";
import type { JWT } from "next-auth/jwt";

// Do not validate secrets at module evaluation: Next.js imports route modules
// during build-time page-data collection, when runtime environment variables
// may not be available. Validate when an auth request is actually handled.
function assertAuthSecret(): void {
  if (!process.env.NEXTAUTH_SECRET) {
    throw new Error("NEXTAUTH_SECRET is not configured in the production environment.");
  }
}

const DISCORD_TOKEN_URL = "https://discord.com/api/oauth2/token";

async function refreshDiscordAccessToken(token: JWT): Promise<JWT> {
  if (!token.refreshToken) {
    return { ...token, authError: "RefreshTokenMissing" };
  }

  try {
    const response = await fetch(DISCORD_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: process.env.DISCORD_CLIENT_ID ?? "",
        client_secret: process.env.DISCORD_CLIENT_SECRET ?? "",
        grant_type: "refresh_token",
        refresh_token: token.refreshToken,
      }),
      cache: "no-store",
    });

    const data = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
      refresh_token?: string;
      error?: string;
    };

    if (!response.ok || !data.access_token) {
      console.error("[auth] Discord token refresh failed", {
        status: response.status,
        error: data.error ?? "unknown",
      });
      return { ...token, authError: "RefreshAccessTokenError" };
    }

    return {
      ...token,
      accessToken: data.access_token,
      accessTokenExpires: Date.now() + (data.expires_in ?? 604800) * 1000,
      refreshToken: data.refresh_token ?? token.refreshToken,
      authError: undefined,
    };
  } catch (error) {
    console.error("[auth] Discord token refresh exception", error);
    return { ...token, authError: "RefreshAccessTokenError" };
  }
}

export const authOptions: AuthOptions = {
  secret: process.env.NEXTAUTH_SECRET,

  providers: [
    DiscordProvider({
      clientId: process.env.DISCORD_CLIENT_ID!,
      clientSecret: process.env.DISCORD_CLIENT_SECRET!,
      authorization: {
        params: { scope: "identify guilds" },
      },
    }),
  ],

  callbacks: {
    async jwt({ token, account }) {
      if (account) {
        token.accessToken = account.access_token;
        token.refreshToken = account.refresh_token;
        token.accessTokenExpires =
          account.expires_at != null
            ? account.expires_at * 1000
            : Date.now() + 604800000;
        token.discordId = account.providerAccountId;
        token.authError = undefined;

        console.info("[auth] Discord OAuth completed", {
          provider: account.provider,
          discordId: account.providerAccountId,
          hasAccessToken: Boolean(account.access_token),
          hasRefreshToken: Boolean(account.refresh_token),
        });

        return token;
      }

      if (
        token.accessToken &&
        token.accessTokenExpires &&
        Date.now() < token.accessTokenExpires - 60_000
      ) {
        return token;
      }

      return refreshDiscordAccessToken(token);
    },

    async session({ session, token }) {
      if (session.user) {
        session.user.id =
          (token.discordId as string | undefined) ??
          (token.sub as string | undefined) ??
          "";

        // Discord OAuth tokens stay server-side in the encrypted NextAuth JWT.
        // Never expose them through the client-visible session object.
        session.user.accessToken = undefined;
      }

      console.info("[auth] Session built", {
        userId: session.user?.id ?? null,
        authError: token.authError ?? null,
      });

      return session;
    },
  },

  events: {
    async signIn({ user, account }) {
      console.info("[auth] signIn", {
        userId: user.id,
        provider: account?.provider ?? null,
      });
    },
  },

  session: {
    strategy: "jwt",
    maxAge: 8 * 60 * 60,
    updateAge: 60 * 60,
  },

  cookies: {
    sessionToken: {
      name: "__Secure-next-auth.session-token",
      options: {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        secure: true,
      },
    },
  },

  debug: process.env.NODE_ENV !== "production",
};

const handler = NextAuth(authOptions);

export async function GET(...args: Parameters<typeof handler>) {
  assertAuthSecret();
  return handler(...args);
}

export async function POST(...args: Parameters<typeof handler>) {
  assertAuthSecret();
  return handler(...args);
}
