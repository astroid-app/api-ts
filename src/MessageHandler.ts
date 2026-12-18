import axios from "axios";
import * as discord from "discord.js";
import { AttachmentBuilder } from "discord.js";
import * as fs from "fs";
import * as path from "path";
import * as guilded from "guilded.js";
var FormData = require("form-data");
import {
	downloadAttachment,
	clearTemporaryAttachments,
} from "./AttachmentProcessor";
import { Attachment } from "./types/Attachment";
import { claimPlatform, releasePlatform } from "./ReadHandler";
import { convertMessage } from "./EmojiHandler";
import * as dotenv from "dotenv";
import { Endpoint } from "./types/Endpoint";
import { getDb } from "./utils/pgsql";
import log from "./utils/logger";
import { response } from "express";
import { reportError, wrapError } from "./ErrorHandler";
import { incrementMessageStatistics } from "./Statistics";

dotenv.config();

type UpdatedJson = Endpoint;

type SendTask = {
	platform: string;
	run: () => Promise<boolean>;
};

var formdata = new FormData();

function formatSendError(error: any): string {
	if (axios.isAxiosError(error)) {
		const status = error.response?.status;
		const statusText = error.response?.statusText;
		const data = error.response?.data;
		const dataText = data !== undefined ? JSON.stringify(data) : "no response body";
		return [
			`AxiosError: ${error.message}`,
			status ? `status=${status}` : "status=unknown",
			statusText ? `statusText=${statusText}` : "statusText=unknown",
			`response=${dataText}`,
			error.stack ? `stack=${error.stack}` : "",
		]
			.filter(Boolean)
			.join(" | ");
	}

	if (error instanceof Error) {
		return error.stack
			? `${error.message} | stack=${error.stack}`
			: error.message;
	}

	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
}

async function executeSendTasksInParallel(
	tasks: SendTask[],
	endpoint: bigint
): Promise<boolean> {
	if (tasks.length === 0) return true;

	const settled = await Promise.allSettled(tasks.map((task) => task.run()));
	let hadSuccess = false;

	for (let i = 0; i < settled.length; i++) {
		const result = settled[i];
		const platform = tasks[i].platform;

		if (result.status === "fulfilled") {
			if (result.value) {
				hadSuccess = true;
			} else {
				const stack = new Error(
					`Send handler for ${platform} returned false without throwing`
				).stack;
				log(
					"ERROR",
					`Sending to ${platform} failed.`,
					stack ?? "no stack available"
				);
			}
		} else {
			// A thrown rejection carries a real error object (unlike the
			// fulfilled-false case above), so this is the single reliable
			// point to notify admins - report it here rather than at each
			// individual send_to_* call site to avoid duplicate webhooks.
			await reportError(endpoint, wrapError(`Sending to ${platform} failed`, result.reason));
		}
	}

	return hadSuccess;
}

export async function updateMeta(
	endpoint: bigint,
	meta_data: Record<string, any>
): Promise<Endpoint | undefined> {
	const db = await getDb();
	if (!db) {
		await reportError(endpoint, new Error("Database not initialized"));
		return undefined;
	}
	try {
		// Set only the given meta keys in a single statement, so concurrent
		// writers to other keys (e.g. the queue) are never overwritten.
		const params: any[] = [endpoint.toString()];
		let expr = "jsonb_set(data, '{meta}', COALESCE(data->'meta', '{}'::jsonb), true)";
		for (const [key, value] of Object.entries(meta_data)) {
			params.push(key);
			const keyParam = `$${params.length}`;
			if (value === undefined) {
				expr = `(${expr} #- ARRAY['meta', ${keyParam}::text])`;
				continue;
			}
			params.push(JSON.stringify(value));
			expr = `jsonb_set(${expr}, ARRAY['meta', ${keyParam}::text], $${params.length}::jsonb, true)`;
		}
		const { rows } = await db.query(
			`UPDATE endpoints SET data = ${expr} WHERE id = $1 RETURNING data`,
			params
		);
		if (rows.length === 0) {
			log("ERROR", `Endpoint '${endpoint}' not found`);
			return undefined;
		}
		return rows[0].data as Endpoint;
	} catch (err) {
		await reportError(endpoint, wrapError("Failed to update meta", err));
		return undefined;
	} finally {
		db.release();
	}
}
export async function distribute(
	endpoint: bigint,
	updated_json: UpdatedJson
): Promise<boolean> {
	updated_json = JSON.parse(JSON.stringify(updated_json));
	log("DEBUG", JSON.stringify(updated_json));
	log("DEBUG", "Distributing message to all platforms");
	try {
		const sender = updated_json.meta.message
			.sender as keyof typeof updated_json.meta.read;
		const registered_platforms = Object.keys(
			updated_json.config.channels
		).filter(
			(platform) =>
				Array.isArray(updated_json.config.channels[platform]) &&
				updated_json.config.channels[platform]?.length > 0
		);
		if (sender != "api") {
			updated_json.meta.read[sender] = true;
		}
		let attachments: Attachment[] | null = null;
		if (updated_json.meta.message.attachments?.length > 0) {
			attachments = [];
			for (const attachment of updated_json.meta.message.attachments) {
				try {
					const file = await downloadAttachment(
						attachment,
						registered_platforms
					);
					if (file) {
						attachments.push(file);
					} else {
						log("WARN", `Attachment ${attachment} not found.`);
					}
				} catch (e) {
					throw wrapError(`Failed to download attachment ${attachment}`, e);
				}
			}
		}
		log("DEBUG", "Sending message to all platforms");
		let sendResults: Record<string, boolean> = {};
		if (updated_json.meta.message.sender == "discord") {
			try {
				sendResults.discord = await send_from_discord(
					updated_json,
					endpoint,
					attachments
				);
			} catch (e) {
				await reportError(endpoint, wrapError("Failed to send from Discord", e));
				sendResults.discord = true;
			}
		}
		if (updated_json.meta.message.sender == "guilded") {
			try {
				sendResults.guilded = await send_from_guilded(
					updated_json,
					endpoint,
					attachments
				);
			} catch (e) {
				await reportError(endpoint, wrapError("Failed to send from Guilded", e));
				sendResults.guilded = true;
			}
		}
		if (updated_json.meta.message.sender == "nerimity") {
			try {
				sendResults.nerimity = await send_from_nerimity(
					updated_json,
					endpoint,
					attachments
				);
			} catch (e) {
				await reportError(endpoint, wrapError("Failed to send from Nerimity", e));
				sendResults.nerimity = true;
			}
		}
		if (updated_json.meta.message.sender == "revolt") {
			try {
				sendResults.revolt = await send_from_revolt(
					updated_json,
					endpoint,
					attachments
				);
			} catch (e) {
				await reportError(endpoint, wrapError("Failed to send from Revolt", e));
				sendResults.revolt = true;
			}
		}
		for (const [platform, result] of Object.entries(sendResults)) {
			if (!result) log("ERROR", `Sending to ${platform} failed.`);
		}
		// Fire-and-forget so a statistics failure never blocks or fails delivery.
		incrementMessageStatistics(endpoint, updated_json.meta.message.sender).catch((e) =>
			log("ERROR", "Failed to update statistics:", e instanceof Error ? e.message : String(e))
		);
		let db = await getDb();
		if (!db) {
			await reportError(endpoint, new Error("Database not initialized"));
			return false;
		}
		try {
			const resetRead = {
				discord: false,
				guilded: false,
				nerimity: false,
				revolt: false,
			};
			await db.query(
				"UPDATE endpoints SET data = jsonb_set(data, '{meta,read}', $2::jsonb) WHERE id = $1",
				[endpoint.toString(), JSON.stringify(resetRead)]
			);
			updated_json.meta.message = {
				attachments: [],
				author: {
					avatar: null,
					id: null,
					name: null,
				},
				content: null,
				embed: {
					description: "None",
					fields: [],
					footer: "None",
					image: "None",
					thumbnail: "None",
					title: "None",
				},
				isReply: false,
				reply: {
					author: null,
					message: null,
				},
				sender: null,
				"sender-channel": null,
			};
			await db.query(
				"UPDATE endpoints SET data = jsonb_set(data, '{meta,message}', $2::jsonb) WHERE id = $1",
				[endpoint.toString(), JSON.stringify(updated_json.meta.message)]
			);
			return true;
		} catch (e) {
			await reportError(endpoint, wrapError("Failed to update endpoint data", e));
		} finally {
			db.release();
		}
	} catch (e) {
		await reportError(endpoint, wrapError("Failed to distribute message", e));
		return false;
	}
	return false;
}

export async function send_from_discord(
	updated_json: UpdatedJson,
	endpoint: bigint,
	attachments: Attachment[] | null = null
) {
	log("DEBUG", "Sending message from Discord");
	const tasks: SendTask[] = [
		{
			platform: "guilded",
			run: () => send_to_guilded(updated_json, endpoint, attachments),
		},
		{
			platform: "nerimity",
			run: () => send_to_nerimity(updated_json, endpoint, attachments),
		},
	];

	if (updated_json.config.isbeta === true) {
		log("DEBUG", "Scheduling send_to_revolt from Discord (beta mode)");
		tasks.push({
			platform: "revolt",
			run: () => send_to_revolt(updated_json, endpoint, attachments),
		});
	} else {
		log("DEBUG", "Skipping send_to_revolt from Discord (isbeta=false)");
	}

	return executeSendTasksInParallel(tasks, endpoint);
}

export async function send_from_nerimity(
	updated_json: UpdatedJson,
	endpoint: bigint,
	attachments: Attachment[] | null = null
) {
	const tasks: SendTask[] = [
		{
			platform: "discord",
			run: () => send_to_discord(updated_json, endpoint, attachments),
		},
		{
			platform: "guilded",
			run: () => send_to_guilded(updated_json, endpoint, attachments),
		},
	];

	if (updated_json.config.isbeta === true) {
		log("DEBUG", "Scheduling send_to_revolt from Nerimity (beta mode)");
		tasks.push({
			platform: "revolt",
			run: () => send_to_revolt(updated_json, endpoint, attachments),
		});
	} else {
		log("DEBUG", "Skipping send_to_revolt from Nerimity (isbeta=false)");
	}

	return executeSendTasksInParallel(tasks, endpoint);
}

export async function send_from_revolt(
	updated_json: UpdatedJson,
	endpoint: bigint,
	attachments: Attachment[] | null = null
) {
	log(
		"DEBUG",
		"Source is Revolt; not sending back to Revolt to avoid loop"
	);
	const tasks: SendTask[] = [
		{
			platform: "discord",
			run: () => send_to_discord(updated_json, endpoint, attachments),
		},
	];

	if (updated_json.config.isbeta === true) {
		tasks.push(
			{
				platform: "guilded",
				run: () => send_to_guilded(updated_json, endpoint, attachments),
			},
			{
				platform: "nerimity",
				run: () => send_to_nerimity(updated_json, endpoint, attachments),
			}
		);
	}

	return executeSendTasksInParallel(tasks, endpoint);
}

export async function send_from_guilded(
	updated_json: UpdatedJson,
	endpoint: bigint,
	attachments: Attachment[] | null = null
) {
	return true;
}

export async function send_to_discord(
	updated_json: UpdatedJson,
	endpoint: bigint,
	attachments: Attachment[] | null = null
) {
	if (updated_json.config.channels.discord.length === 0) return true;
	let claimed = false;
	try {
		claimed = await claimPlatform(endpoint, "discord");
		log("DEBUG", `Discord claimed by this sender: ${claimed}`);
		if (claimed) {
			let webhook: string;
			try {
				let senderChannel: string;
				senderChannel = updated_json.meta.message["sender-channel"] ?? "";
				if (senderChannel === "") {
					log(
						"ERROR",
						`No sender channel found in message: ${JSON.stringify(
							updated_json.meta.message
						)}`
					);
					return true;
				}
				if (updated_json.config.channels.guilded.includes(senderChannel)) {
					webhook =
						updated_json.config.webhooks.discord[
						updated_json.config.channels.guilded.indexOf(senderChannel)
						];
				} else if (
					updated_json.config.channels.nerimity.includes(senderChannel)
				) {
					webhook =
						updated_json.config.webhooks.discord[
						updated_json.config.channels.nerimity.indexOf(senderChannel)
						];
				} else if (
					updated_json.config.channels.revolt.includes(senderChannel)
				) {
					webhook =
						updated_json.config.webhooks.discord[
						updated_json.config.channels.revolt.indexOf(senderChannel)
						];
				} else {
					log(
						"ERROR",
						`The channel ${senderChannel} (${updated_json.meta.message.sender}) does not seem to be a registered channel on other platforms.`
					);
					return true;
				}
			} catch {
				return true;
			}
			const nextcord_files: any[] = [];
			if (attachments) {
				for (const attachment of attachments) {
					const filePath = path.resolve(attachment.path);
					if (!fs.existsSync(filePath))
						throw new Error(`Attachment file not found: ${attachment.path}`);
					let attachmentData: Buffer;
					try {
						attachmentData = fs.readFileSync(filePath);
					} catch (err) {
						throw wrapError(
							`Failed to read attachment file: ${attachment.name}`,
							err
						);
					}
					const file = new AttachmentBuilder(attachmentData, {
						name: attachment.name,
					});
					nextcord_files.push(file);
				}
			}
			updated_json.meta.message.content = await convertMessage(
				updated_json.meta.message.content,
				updated_json.meta.message.sender ?? "",
				"discord",
				endpoint
			);
			// Webhook executes are not idempotent: discord.js by default silently
			// retries on timeout/ECONNRESET/5xx even when Discord already created
			// the message, which posts it twice. Disable retries for sends.
			const webhookClient = new discord.WebhookClient(
				{ url: webhook },
				{ rest: { retries: 0, timeout: 30_000 } }
			);
			let message_content = updated_json.meta.message.content;
			if (
				message_content === null ||
				message_content === "" ||
				message_content === " "
			) {
				if (
					updated_json.meta.message.attachments &&
					updated_json.meta.message.attachments.length > 0
				) {
					message_content = "\u200e ";
				}
			}
			if (updated_json.meta.message.isReply === true) {
				const reply_emoji_filtered = await convertMessage(
					updated_json.meta.message.reply.message,
					updated_json.meta.message.sender ?? "",
					"discord",
					endpoint
				);
				message_content = `> **${updated_json.meta.message.reply.author}**\n> ${reply_emoji_filtered}\n\n${message_content}`;
			}
			let response = await webhookClient.send({
				content: message_content,
				avatarURL: updated_json.meta.message.author.avatar,
				username: updated_json.meta.message.author.name,
				files: nextcord_files,
			});
			for (const file of nextcord_files) {
				if (typeof file.destroy === "function") {
					file.destroy();
				}
			}
			claimed = false; // sent - keep the claim even if a later step throws
			log("INFO", "Sent to discord");
			if (response.id) {
				return true;
			} else {
				await reportError(endpoint, new Error("Failed to send message to Discord: No response ID"));
				return false;
			}
		} else {
			log("DEBUG", "Skipping send_to_discord: already sent for this message");
			return true;
		}
	} catch (e) {
		if (claimed) await releasePlatform(endpoint, "discord");
		throw wrapError("Failed to send to Discord", e);
	}
}

export async function send_to_guilded(
	updated_json: UpdatedJson,
	endpoint: bigint,
	attachments: Attachment[] | null = null
) {
	return true;
}

export async function send_to_nerimity(
	updated_json: UpdatedJson,
	endpoint: bigint,
	attachments: Attachment[] | null = null
) {
	log("DEBUG", "Sending to nerimity");
	if (updated_json.config.channels.nerimity.length === 0) return true;
	let claimed = false;
	try {
		claimed = await claimPlatform(endpoint, "nerimity");
		if (claimed) {
			const response_json = updated_json;
			let sender_channel = response_json.meta.message["sender-channel"] ?? "";
			const discord_channels = response_json.config.channels.discord;
			let channel_id: string | null = null;
			let webhook_url: string | null = null;
			try {
				if (sender_channel === "") {
					log(
						"ERROR",
						`No sender channel found in message: ${JSON.stringify(
							response_json.meta.message
						)}`
					);
					return true;
				}
				if (discord_channels.includes(sender_channel)) {
					channel_id =
						response_json.config.channels.nerimity[
						discord_channels.indexOf(sender_channel)
						];
				} else if (
					response_json.config.channels.guilded.includes(sender_channel)
				) {
					channel_id =
						response_json.config.channels.nerimity[
						response_json.config.channels.guilded.indexOf(sender_channel)
						];
				} else if (
					response_json.config.channels.revolt.includes(sender_channel)
				) {
					channel_id =
						response_json.config.channels.nerimity[
						response_json.config.channels.revolt.indexOf(sender_channel)
						];
				} else {
					throw new Error(
						`The channel ${sender_channel} (${updated_json.meta.message.sender}) does not seem to be a registered channel on other platforms.`
					);
				}
				if (
					updated_json.config.isbeta === true &&
					response_json.config.webhooks.nerimity.length > 0
				) {
					const index = response_json.config.channels.nerimity.indexOf(
						channel_id
					);
					if (index >= 0) {
						const candidate = response_json.config.webhooks.nerimity[index];
						if (candidate && candidate.startsWith("http")) {
							webhook_url = candidate;
						}
					}
				}
			} catch {
				return true;
			}
			const message_author_name = response_json.meta.message.author.name;
			const original_message_content = response_json.meta.message.content ?? "";
			let message_content =
				(await convertMessage(
					original_message_content,
					updated_json.meta.message.sender ?? "",
					"nerimity",
					endpoint
				)) ?? original_message_content;
			if (message_content.trim() === "" && original_message_content.trim() !== "") {
				message_content = original_message_content;
			}

			const authToken = updated_json.config.isbeta
				? process.env.BETA_NERIMITY_TOKEN
				: process.env.NERIMITY_TOKEN;
			const headers = authToken ? { Authorization: authToken } : {};
			if (webhook_url) {
				log("DEBUG", `Sending to nerimity via webhook: ${webhook_url}`);
			} else {
				log("DEBUG", `Sending to nerimity via API channel: ${channel_id}`);
			}
			let payload: any;
			if (webhook_url) {
				const webhook_content =
					(await convertMessage(
						response_json.meta.message.content ?? "",
						updated_json.meta.message.sender ?? "",
						"nerimity",
						endpoint
					)) ?? response_json.meta.message.content ?? "";
				payload = {
					"content": webhook_content,
					"username": response_json.meta.message.author.name,
					"avatarUrl": response_json.meta.message.author.avatar,
				}
				if (response_json.meta.message.isReply) {
					const reply_emoji_filtered = await convertMessage(
						updated_json.meta.message.reply.message,
						updated_json.meta.message.sender ?? "",
						"nerimity",
						endpoint
					);
					payload.content = `> **${updated_json.meta.message.reply.author}**: ${reply_emoji_filtered}\n\n**${message_author_name}**: ${message_content}`;
				}
			} else {
				payload = {
					content: `**${message_author_name}**: ${message_content}`,
				};

				if (updated_json.meta.message.isReply) {
					const reply_emoji_filtered = await convertMessage(
						updated_json.meta.message.reply.message,
						updated_json.meta.message.sender ?? "",
						"nerimity",
						endpoint
					);
					payload.content = `> **${updated_json.meta.message.reply.author}**: ${reply_emoji_filtered}\n\n**${message_author_name}**: ${message_content}`;
				}
			}

			let nerimityCdnFileId: string | null = null;
			if (attachments && attachments.length > 0) {
				try {
					if (
						attachments[0].name.includes("../") ||
						attachments[0].name.includes("..\\")
					) {
						throw new Error("Invalid file path");
					} else {
						const filePath = path.resolve(attachments[0].path);
						const fileSize = fs.statSync(filePath).size;

						try {
							const cdnTokenResponse = await axios.post(
								`https://nerimity.com/api/channels/${channel_id}/cdn/token`, 
								null,
								{ headers }
							);
							if (cdnTokenResponse.status === 200 && cdnTokenResponse.data.token) {
								let cdnHeaders = {
									"Authorization": `${cdnTokenResponse.data.token}`,
									"Content-Type": attachments[0].type || "application/octet-stream",
									"Content-Length": fileSize,
									"File-Name": encodeURIComponent(path.basename(attachments[0].name)),
								};
								const attachResponse = await axios.post(
									`https://cdn.nerimity.com/attachments/${String(channel_id).trim()}`,
									fs.createReadStream(filePath),
									{ headers: cdnHeaders, maxBodyLength: Infinity }
								);
								if (
									attachResponse.status === 200 &&
									attachResponse.data.fileId
								) {
									nerimityCdnFileId = attachResponse.data.fileId;
									payload["nerimityCdnFileId"] = nerimityCdnFileId;
								} else {
									await reportError(
										endpoint,
										new Error(`Failed to attach file to Nerimity CDN. Response: ${attachResponse.status}, ${attachResponse.statusText}`)
									);
									return false;
								}
							} else {
								await reportError(
									endpoint,
									new Error(`Failed to upload file to Nerimity CDN. Response: ${cdnTokenResponse.status}, ${cdnTokenResponse.statusText}`)
								);
								return false;
							}
						} catch (e) {
							await reportError(endpoint, wrapError("Error uploading attachment to nerimity", e));
							return false;
						}
					}
				} catch (e) {
					await reportError(endpoint, wrapError("Error uploading attachment to nerimity", e, ));
					return false;
				}
			}

			const targetUrl = webhook_url
				? webhook_url
				: `https://nerimity.com/api/channels/${channel_id}/messages`;
			const requestConfig = webhook_url ? {} : { headers };
			let response = await axios.post(targetUrl, payload, requestConfig);
			if (response.status !== 200) {
				await reportError(
					endpoint,
					new Error(`Failed to send message to Nerimity. Response: ${response.status}, ${response.statusText}`)
				);
				return false;
			}
			claimed = false; // sent - keep the claim
			log("INFO", "Sent to nerimity");
			return true;
		} else {
			log("DEBUG", "Skipping send_to_nerimity: already sent for this message");
			return true;
		}
	} catch (e: any) {
		if (claimed) await releasePlatform(endpoint, "nerimity");
		if (e.isAxiosError && e.response) {
			throw wrapError(
				`Failed to send to Nerimity: Status ${e.response.status}, ${e.response.statusText
				}, Body: ${JSON.stringify(e.response.data)}`,
				e
			);
		} else {
			throw wrapError("Failed to send to Nerimity", e);
		}
	}
}

export async function send_to_revolt(
	updated_json: UpdatedJson,
	endpoint: bigint,
	attachments: Attachment[] | null = null
) {
	if (updated_json.config.channels.revolt.length === 0) return true;
	if (await claimPlatform(endpoint, "revolt")) {
		log("DEBUG", "Sending to revolt");
		let channel_id: string;
		try {
			let senderChannel: string;
			senderChannel = updated_json.meta.message["sender-channel"] ?? "";
			if (senderChannel === "") {
				throw new Error(
					`No sender channel found in message: ${JSON.stringify(
						updated_json.meta.message
					)}`
				);
			}
			if (updated_json.config.channels.discord.includes(senderChannel)) {
				channel_id =
					updated_json.config.channels.revolt[
					updated_json.config.channels.discord.indexOf(senderChannel)
					];
			} else if (updated_json.config.channels.guilded.includes(senderChannel)) {
				channel_id =
					updated_json.config.channels.revolt[
					updated_json.config.channels.guilded.indexOf(senderChannel)
					];
			} else if (
				updated_json.config.channels.nerimity.includes(senderChannel)
			) {
				channel_id =
					updated_json.config.channels.revolt[
					updated_json.config.channels.nerimity.indexOf(senderChannel)
					];
			} else {
				throw new Error(
					`The channel ${senderChannel} (${updated_json.meta.sender}) does not seem to be a registered channel on other platforms.`
				);
			}
		} catch (e) {
			if (e instanceof Error) {
				throw e;
			}
			throw wrapError(formatSendError(e), e);
		}
		const headers = {
			"X-Bot-Token": updated_json.config.isbeta
				? process.env.BETA_REVOLT_TOKEN || process.env.REVOLT_TOKEN
				: process.env.REVOLT_TOKEN,
		};
		if (!headers["X-Bot-Token"]) {
			throw new Error(
				`Missing Revolt token for ${updated_json.config.isbeta ? "beta" : "live"} mode`
			);
		}
		const url = `https://api.stoat.chat/channels/${channel_id}/messages`;
		const payload = {
			masquerade: {
				avatar: updated_json.meta.message.author.avatar,
				name: updated_json.meta.message.author.name,
			},
			content: updated_json.meta.message.content,
		};

		try {
			const axiosResponse = await axios.post(url, payload, { headers });
			log(
				"INFO",
				`Sent to revolt. Response: ${axiosResponse.status}, ${axiosResponse.statusText
				} ${JSON.stringify(axiosResponse.data)}`
			);
			return true;
		} catch (e) {
			await releasePlatform(endpoint, "revolt");
			const response = axios.isAxiosError(e) ? e.response : undefined;
			log("REQ_DEBUG", `Failed to send to revolt. URL: ${url}, Payload: ${JSON.stringify(payload)}, Headers: ${JSON.stringify(headers)}\Response: ${response?.status}, ${response?.statusText}, Body: ${JSON.stringify(response?.data)}`);
			if (e instanceof Error) {
				throw e;
			}
			throw wrapError(formatSendError(e), e);
		}
	} else {
		log("DEBUG", "Skipping send_to_revolt: already claimed by another sender");
		return true;
	}
}

// ---------------------------------------------------------------------------
// Test messages
// ---------------------------------------------------------------------------

export const TEST_MESSAGE_PLATFORMS = ["discord", "nerimity", "revolt"] as const;
export type TestMessagePlatform = (typeof TEST_MESSAGE_PLATFORMS)[number];

export type TestMessageResult = {
	platform: TestMessagePlatform;
	channel: string;
	ok: boolean;
	error?: string;
};

export type Bridge = {
	index: number;
	channels: Partial<Record<TestMessagePlatform, string>>;
};

const TEST_MESSAGE_AUTHOR = "Astroid";
const TEST_MESSAGE_AVATAR = "https://api.astroid.cc/assets/logo";

/**
 * Finds the bridge a channel belongs to. Bridges are stored column-wise:
 * config.channels.<platform>[i] are all linked with each other for the same i.
 */
export function findBridgeByChannel(
	endpoint: Endpoint,
	channelId: string
): Bridge | null {
	const channels = endpoint.config?.channels ?? ({} as Endpoint["config"]["channels"]);
	for (const platform of TEST_MESSAGE_PLATFORMS) {
		const list = Array.isArray(channels[platform]) ? channels[platform] : [];
		const index = list.findIndex((c: unknown) => String(c) === channelId);
		if (index === -1) continue;

		const bridge: Bridge = { index, channels: {} };
		for (const p of TEST_MESSAGE_PLATFORMS) {
			const linked = Array.isArray(channels[p]) ? channels[p][index] : undefined;
			if (linked !== undefined && linked !== null && String(linked).trim() !== "") {
				bridge.channels[p] = String(linked);
			}
		}
		return bridge;
	}
	return null;
}

async function sendTestToDiscord(
	endpoint: Endpoint,
	index: number,
	content: string
): Promise<void> {
	const webhook = endpoint.config.webhooks?.discord?.[index];
	if (!webhook || !String(webhook).startsWith("http")) {
		throw new Error("No Discord webhook configured for this bridge");
	}
	const webhookClient = new discord.WebhookClient(
		{ url: webhook },
		{ rest: { retries: 0, timeout: 30_000 } }
	);
	try {
		const response = await webhookClient.send({
			content,
			username: TEST_MESSAGE_AUTHOR,
			avatarURL: TEST_MESSAGE_AVATAR,
		});
		if (!response.id) throw new Error("Discord returned no message id");
	} finally {
		webhookClient.destroy();
	}
}

async function sendTestToNerimity(
	endpoint: Endpoint,
	index: number,
	channelId: string,
	content: string
): Promise<void> {
	const candidate = endpoint.config.webhooks?.nerimity?.[index];
	const webhookUrl =
		endpoint.config.isbeta === true && candidate && String(candidate).startsWith("http")
			? String(candidate)
			: null;

	if (webhookUrl) {
		await axios.post(webhookUrl, {
			content,
			username: TEST_MESSAGE_AUTHOR,
			avatarUrl: TEST_MESSAGE_AVATAR,
		});
		return;
	}

	const authToken = endpoint.config.isbeta
		? process.env.BETA_NERIMITY_TOKEN
		: process.env.NERIMITY_TOKEN;
	if (!authToken) {
		throw new Error(
			`Missing Nerimity token for ${endpoint.config.isbeta ? "beta" : "live"} mode`
		);
	}
	await axios.post(
		`https://nerimity.com/api/channels/${channelId}/messages`,
		{ content: `**${TEST_MESSAGE_AUTHOR}**: ${content}` },
		{ headers: { Authorization: authToken } }
	);
}

async function sendTestToRevolt(
	endpoint: Endpoint,
	channelId: string,
	content: string
): Promise<void> {
	const botToken = endpoint.config.isbeta
		? process.env.BETA_REVOLT_TOKEN || process.env.REVOLT_TOKEN
		: process.env.REVOLT_TOKEN;
	if (!botToken) {
		throw new Error(
			`Missing Revolt token for ${endpoint.config.isbeta ? "beta" : "live"} mode`
		);
	}
	await axios.post(
		`https://api.stoat.chat/channels/${channelId}/messages`,
		{
			content,
			masquerade: { name: TEST_MESSAGE_AUTHOR, avatar: TEST_MESSAGE_AVATAR },
		},
		{ headers: { "X-Bot-Token": botToken } }
	);
}

/**
 * Sends a test message to every channel of the bridge that `channelId`
 * (a Discord, Nerimity or Revolt channel id) belongs to, including that
 * channel itself.
 *
 * This deliberately bypasses the message queue, meta.message and the
 * meta.read claim flags, so it can never interfere with a real message that
 * is being distributed at the same time.
 *
 * Returns null if the channel is not part of any bridge of this endpoint.
 */
export async function sendTestMessage(
	endpointId: bigint,
	endpoint: Endpoint,
	channelId: string,
	content: string
): Promise<{ bridge: Bridge; results: TestMessageResult[] } | null> {
	const bridge = findBridgeByChannel(endpoint, channelId);
	if (!bridge) return null;

	const targets = Object.entries(bridge.channels) as [TestMessagePlatform, string][];
	const settled = await Promise.allSettled(
		targets.map(([platform, channel]) => {
			switch (platform) {
				case "discord":
					return sendTestToDiscord(endpoint, bridge.index, content);
				case "nerimity":
					return sendTestToNerimity(endpoint, bridge.index, channel, content);
				case "revolt":
					return sendTestToRevolt(endpoint, channel, content);
			}
		})
	);

	const results: TestMessageResult[] = settled.map((result, i) => {
		const [platform, channel] = targets[i];
		if (result.status === "fulfilled") {
			log("INFO", `Sent test message to ${platform} channel ${channel} (endpoint ${endpointId})`);
			return { platform, channel, ok: true };
		}
		const error = formatSendError(result.reason);
		log("WARN", `Test message to ${platform} channel ${channel} failed (endpoint ${endpointId}): ${error}`);
		// Only the short message goes back to the caller; the full error with
		// stack and response body stays in the logs.
		const reason = result.reason;
		const shortError = axios.isAxiosError(reason)
			? `${reason.response?.status ?? "network error"}: ${JSON.stringify(reason.response?.data ?? reason.message)}`
			: reason instanceof Error
				? reason.message
				: String(reason);
		return { platform, channel, ok: false, error: shortError };
	});

	return { bridge, results };
}
