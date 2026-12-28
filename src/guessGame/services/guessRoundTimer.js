import { logger } from '../../utils/logger.js';
import { getGuildSettings, listActiveRounds, tryExpireRound, getRoundDurationMs } from '../guessGameStore.js';
import { closeRoundPromptMessage } from './guessGame.js';
import { createGuessTimeoutContainer } from '../utils/components.js';
import { sendComponentsV2 } from '../utils/replies.js';

const TIMEOUT_NOTICE_VISIBLE_MS = 5000;

/** @type {Map<string, NodeJS.Timeout>} */
const roundExpiryTimers = new Map();

export function clearRoundExpiry(guildId) {
  const timer = roundExpiryTimers.get(guildId);
  if (timer) {
    clearTimeout(timer);
    roundExpiryTimers.delete(guildId);
  }
}

export async function handleRoundExpired(client, guildId) {
  roundExpiryTimers.delete(guildId);

  const now = Date.now();
  const claim = await tryExpireRound(client, guildId, now);

  if (!claim.ok) {
    if (claim.reason === 'not_yet' && claim.expiresAt) {
      scheduleRoundExpiry(client, guildId, claim.expiresAt);
    }
    return;
  }

  const secret = claim.round.secret_number;
  const promptMessageId = claim.round.prompt_message_id;

  const settings = await getGuildSettings(client, guildId);
  if (!settings?.game_channel_id) {
    return;
  }

  const channel = await client.channels.fetch(settings.game_channel_id).catch(() => null);

  if (channel?.isTextBased()) {
    await closeRoundPromptMessage(channel, promptMessageId, 'expired');
  }

  if (settings.enabled === 1 && channel?.isTextBased()) {
    try {
      const notice = await sendComponentsV2(channel, createGuessTimeoutContainer({ secret }));
      setTimeout(() => {
        notice.delete().catch((err) => {
          logger.warn(`Could not delete guess timeout message ${notice.id}: ${err.message}`);
        });
      }, TIMEOUT_NOTICE_VISIBLE_MS);
    } catch (err) {
      logger.warn(`Could not send guess timeout message in ${channel.id}: ${err.message}`);
    }
  }

  if (settings.enabled === 1) {
    const { scheduleNextRound } = await import('./guessScheduler.js');
    await scheduleNextRound(client, guildId);
  }

  logger.info(`Guess round timed out in guild ${guildId} (answer: ${secret})`);
}

export function scheduleRoundExpiry(client, guildId, expiresAt) {
  clearRoundExpiry(guildId);

  const delayMs = Math.max(0, expiresAt - Date.now());
  const timer = setTimeout(() => {
    handleRoundExpired(client, guildId).catch((err) => {
      logger.error(`Guess round expiry failed for ${guildId}: ${err.message}`);
    });
  }, delayMs);

  roundExpiryTimers.set(guildId, timer);
}

export async function restoreRoundTimers(client) {
  for (const row of await listActiveRounds(client)) {
    const durationMs = row.guild_id
      ? await getRoundDurationMs(client, row.guild_id)
      : 180_000;
    const expiresAt = row.expires_at ?? row.started_at + durationMs;
    scheduleRoundExpiry(client, row.guild_id, expiresAt);
  }
}
