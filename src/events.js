const client = require('./client/whatsapp');
const config = require('../config/config');
const logger = require('./utils/logger');
const { formatMessage } = require('./lib/formatting');
const { summarizeWithLLM } = require('./services/llm');
const commands = require('./commands');

// Auto-summarization message counters
const messageCounters = {};

// User conversation states for toothbrush reminder
const userStates = new Map();
const userTimers = new Map();
const userBedtimes = new Map(); // Store user bedtimes for daily reminders

// Helper function to set timeout for follow-up messages
function setFollowUpTimer(userId, callback, delay = 20 * 60 * 1000) { // 20 minutes in milliseconds
	if (userTimers.has(userId)) {
		clearTimeout(userTimers.get(userId));
	}
	const timer = setTimeout(callback, delay);
	userTimers.set(userId, timer);
}

// Helper function to clear user timer
function clearUserTimer(userId) {
	if (userTimers.has(userId)) {
		clearTimeout(userTimers.get(userId));
		userTimers.delete(userId);
	}
}

// Helper function to reset user state
function resetUserState(userId) {
	userStates.delete(userId);
	clearUserTimer(userId);
}

// Helper function to send daily bedtime reminder
async function sendDailyReminder(userId, chatId) {
	try {
		const chat = await client.getChatById(chatId);
		if (chat) {
			// Send the daily brushing reminder (step 11 from new flow)
			await chat.sendMessage('Hey, here\'s your daily brushing reminder ⏰\n\n"Did you know? Only 1 in 3 people brush at night" 😳\n\nSo have you brushed tonight? Let me know with a "Yes" or "No"');
			
			// Set user state to await brushing response
			userStates.set(userId, 'awaiting_brushing_response');
			
			// Set 20-minute timer for follow-up
			setFollowUpTimer(userId, async () => {
				try {
					await chat.sendMessage(`⏲ Still up? Did you brush tonight\n\nLet me know so I can log it 😊\nYou can reply with a simple "Yes" or "No"`);
					logger.info(`Sent follow-up message to user ${userId} after 20 minutes`);
				} catch (error) {
					logger.error(`Error sending follow-up message to user ${userId}:`, error);
				}
			});
			
			logger.info(`Sent daily reminder to user ${userId} at their bedtime`);
		}
	} catch (error) {
		logger.error(`Error sending daily reminder to user ${userId}:`, error);
	}
}

// Helper function to parse time string to minutes since midnight
function parseTimeToMinutes(timeStr) {
	const timeRegex = /^(0?[1-9]|1[0-2]):([0-5][0-9])\s?(AM|PM|am|pm)$/;
	const match = timeStr.match(timeRegex);
	
	if (!match) return null;
	
	let hours = parseInt(match[1]);
	const minutes = parseInt(match[2]);
	const period = match[3].toUpperCase();
	
	// Convert to 24-hour format
	if (period === 'PM' && hours !== 12) {
		hours += 12;
	} else if (period === 'AM' && hours === 12) {
		hours = 0;
	}
	
	return hours * 60 + minutes;
}

// Helper function to get current time in minutes since midnight (IST timezone)
function getCurrentTimeInMinutes() {
	const now = new Date();
	// Convert UTC to IST (UTC + 5:30)
	const istOffset = 5.5 * 60 * 60 * 1000; // 5 hours 30 minutes in milliseconds
	const istTime = new Date(now.getTime() + istOffset);
	
	return istTime.getHours() * 60 + istTime.getMinutes();
}

// Helper function to get current time in seconds since midnight (IST timezone)
function getCurrentTimeInSeconds() {
	const now = new Date();
	// Convert UTC to IST (UTC + 5:30)
	const istOffset = 5.5 * 60 * 60 * 1000; // 5 hours 30 minutes in milliseconds
	const istTime = new Date(now.getTime() + istOffset);
	
	return istTime.getHours() * 3600 + istTime.getMinutes() * 60 + istTime.getSeconds();
}

// Helper function to calculate milliseconds until next bedtime
function getMillisecondsUntilBedtime(bedtimeMinutes) {
	const currentMinutes = getCurrentTimeInMinutes();
	const currentSeconds = getCurrentTimeInSeconds();
	let minutesUntilBedtime = bedtimeMinutes - currentMinutes;
	
	logger.info(`Time calculation: Bedtime ${bedtimeMinutes} minutes, Current ${currentMinutes} minutes, Difference ${minutesUntilBedtime} minutes`);
	logger.info(`Current IST time: ${new Date(Date.now() + 5.5 * 60 * 60 * 1000).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}`);
	
	// If bedtime has passed today, schedule for tomorrow
	// If bedtime is in the future today, schedule for today
	if (minutesUntilBedtime <= 0) {
		// Bedtime has passed, schedule for tomorrow
		minutesUntilBedtime += 24 * 60; // Add 24 hours
		logger.info(`Bedtime has passed today, scheduling for tomorrow. New delay: ${minutesUntilBedtime} minutes`);
	} else {
		logger.info(`Bedtime is in the future today, scheduling for today. Delay: ${minutesUntilBedtime} minutes`);
	}
	
	const milliseconds = minutesUntilBedtime * 60 * 1000;
	logger.info(`Final calculation: ${minutesUntilBedtime} minutes = ${milliseconds} milliseconds`);
	
	return milliseconds;
}

// Helper function to schedule daily reminder for a user
function scheduleDailyReminder(userId, bedtimeStr, chatId) {
	const bedtimeMinutes = parseTimeToMinutes(bedtimeStr);
	if (!bedtimeMinutes) {
		logger.error(`Failed to parse bedtime: ${bedtimeStr}`);
		return;
	}
	
	// Store bedtime info
	userBedtimes.set(userId, {
		time: bedtimeStr,
		minutes: bedtimeMinutes,
		chatId: chatId
	});
	
	// Calculate delay until next bedtime
	const delay = getMillisecondsUntilBedtime(bedtimeMinutes);
	
	// Convert to human readable format
	const hours = Math.floor(delay / (60 * 60 * 1000));
	const minutes = Math.floor((delay % (60 * 60 * 1000)) / (60 * 1000));
	const seconds = Math.floor((delay % (60 * 1000)) / 1000);
	
	logger.info(`Scheduling reminder for user ${userId} at ${bedtimeStr} (${bedtimeMinutes} minutes)`);
	logger.info(`Reminder will trigger in: ${hours} hours, ${minutes} minutes, ${seconds} seconds`);
	logger.info(`Current time: ${new Date().toLocaleTimeString()}, Target time: ${bedtimeStr}`);
	
	// Schedule the reminder
	const timer = setTimeout(() => {
		logger.info(`Timer triggered for user ${userId} at ${bedtimeStr}`);
		sendDailyReminder(userId, chatId);
		// Schedule next day's reminder
		scheduleDailyReminder(userId, bedtimeStr, chatId);
	}, delay);
	
	// Store the timer
	userTimers.set(`bedtime_${userId}`, timer);
	
	logger.info(`Successfully scheduled daily reminder for user ${userId} at ${bedtimeStr}`);
}

// Initialize daily reminder system (setTimeout-based only)
function initializeDailyReminderChecker() {
	logger.info('Initializing daily reminder system...');
	logger.info('Daily reminder system initialized - using setTimeout-based scheduling only');
}

// Register client events
function setupEvents() {
	// Ready event
	client.on('ready', async () => {
		logger.info('Client is ready!');

		// List all chats for reference
		const chats = await client.getChats();
		logger.info('\nYour chats:');
		chats.forEach((chat, index) => {
			logger.info(`${index}: ${chat.name || 'Unknown'} | ID: ${chat.id._serialized}`);
		});

		// Initialize daily reminder system
		initializeDailyReminderChecker();
		logger.info('Daily reminder system initialized');

		commands.displayHelp();
		commands.promptUser();
	});

	// Message handler
	client.on('message_create', async (message) => {
		logger.info(`Message received: ${message.body}`);

		// Nightly toothbrush reminder workflow
		const userId = message.from;
		const userMessage = message.body.trim().toLowerCase();
		const currentState = userStates.get(userId) || 'idle';

		try {
			// Get the chat for sending messages
			const chat = await message.getChat();
			
			// Step 1: User sends "Hi" - Start registration
			if (userMessage === 'hi' && currentState === 'idle') {
				userStates.set(userId, 'awaiting_bedtime');
				
				// Send registration confirmation
				await chat.sendMessage('Hi! Thanks for reaching out 😄\nI am your Colgate buddy!\n\nI will now send you daily brushing 🪥 reminders around your bedtime 🥱');
				
				// Ask for bedtime
				await chat.sendMessage('What time do you usually go to bed?\nI will use this to tailor my messaging time to your sleep 😴\n\n(Reply in HH:MM AM/PM - for example 10:30 PM)');
				
				logger.info(`User ${userId} started registration process`);
			}
			
			// Step 2: User provides bedtime
			else if (currentState === 'awaiting_bedtime') {
				// Simple regex to validate time format (HH:MM AM/PM)
				const timeRegex = /^(0?[1-9]|1[0-2]):([0-5][0-9])\s?(AM|PM|am|pm)$/;
				
				if (timeRegex.test(message.body.trim())) {
					const bedtime = message.body.trim();
					userStates.set(userId, 'awaiting_brushing_response');
					
					// Confirm bedtime choice
					await chat.sendMessage(`Got it, I'll remind you to brush at ${bedtime} every night 🤝🏻`);
					
					// Send demo message
					await chat.sendMessage(`Here's a demo message for your reference so you know how these reminders would look like -\n\n—\n\nHey, here's your daily brushing reminder ⏰\n\n"Did you know? Only 1 in 3 people brush at night" 😳\n\nSo have you brushed tonight? Let me know with a "Yes" or "No"`);
					
					// Schedule daily reminder at bedtime
					scheduleDailyReminder(userId, bedtime, chat.id._serialized);
					
					// Set 20-minute timer for follow-up
					setFollowUpTimer(userId, async () => {
						try {
							await chat.sendMessage(`⏲ Still up? Did you brush tonight\n\nLet me know so I can log it 😊\nYou can reply with a simple "Yes" or "No"`);
							logger.info(`Sent follow-up message to user ${userId} after 20 minutes`);
						} catch (error) {
							logger.error(`Error sending follow-up message to user ${userId}:`, error);
						}
					});
					
					logger.info(`User ${userId} set bedtime to ${bedtime}`);
				} else {
					await chat.sendMessage('Please provide your bedtime in HH:MM AM/PM format (e.g., 10:30 PM)');
				}
			}
			
			// Step 3: User responds to brushing question
			else if (currentState === 'awaiting_brushing_response') {
				clearUserTimer(userId); // Clear the 20-minute timer
				
				if (userMessage === 'yes') {
					userStates.set(userId, 'awaiting_peer_reminder');
					
					// Success message
					await chat.sendMessage('🎉 Great job! Let\'s keep building on this habit one day at a time 💪🏼');
					
					// Ask about peer reminders
					await chat.sendMessage('Would you like me to remind your family and friends too?\nShow that you care about them 👫\n\nReply with a Yes or No');
					
					logger.info(`User ${userId} confirmed brushing`);
				} else if (userMessage === 'no') {
					// Encouraging message and end journey
					await chat.sendMessage('Oh, no worries, keep trying!\nI\'ll check in again tomorrow 😇');
					
					resetUserState(userId);
					logger.info(`User ${userId} did not brush, journey ended`);
				} else {
					await chat.sendMessage('Please reply with "Yes" or "No"');
				}
			}
			
			// Step 4: User responds to peer reminder question
			else if (currentState === 'awaiting_peer_reminder') {
				if (userMessage === 'yes') {
					// Send shareable message
					await chat.sendMessage('Hey, did you brush tonight? 🤨\nAre you one of those 3 people who don\'t brush their teeth before sleeping? 🧐\nDon\'t be that person. I care about you and your dental health 🫶🏻\n\nPlease brush if you haven\'t already 😄');
					
					// Final message
					await chat.sendMessage('Okay! See you tomorrow 😊');
					
					resetUserState(userId);
					logger.info(`User ${userId} completed full journey with peer reminder`);
				} else if (userMessage === 'no') {
					// End journey
					await chat.sendMessage('Okay! See you tomorrow 😊');
					
					resetUserState(userId);
					logger.info(`User ${userId} completed journey without peer reminder`);
				} else {
					await chat.sendMessage('Please reply with "Yes" or "No"');
				}
			}

		} catch (error) {
			logger.error(`Error in toothbrush reminder workflow for user ${userId}:`, error);
			try {
				const chat = await message.getChat();
				await chat.sendMessage('Sorry, I encountered an error. Please try again by sending "hi" to restart.');
			} catch (chatError) {
				logger.error('Error sending error message:', chatError);
			}
			resetUserState(userId);
		}

		// TODO: Disable auto-summarization for now

		// // Increment message counter for the chat
		// const chatId = message.from;
		// logger.debug(`Message counter for chat ${chatId}: ${messageCounters[chatId] || 0}`);

		// if (!messageCounters[chatId]) {
		// 	messageCounters[chatId] = 0;
		// }
		// messageCounters[chatId]++;

		// // Check if auto-summarization is triggered
		// if (messageCounters[chatId] >= config.whatsapp.autoSummaryThreshold) {
		// 	logger.info(`Auto-summarization triggered for chat: ${chatId}`);
		// 	messageCounters[chatId] = 0; // Reset counter

		// 	try {
		// 		const chat = await message.getChat();
		// 		const chatMessages = await chat.fetchMessages({ limit: config.whatsapp.autoSummaryThreshold });
		// 		const formattedMessages = chatMessages.map(msg => formatMessage(msg));

		// 		logger.info('Generating auto-summary...');
		// 		const summary = await summarizeWithLLM(formattedMessages);
		// 		await chat.sendMessage(`*Auto-Generated Summary of Last ${config.whatsapp.autoSummaryThreshold} Messages:*\n\n${summary}`);
		// 		logger.info('Auto-summary sent to chat');
		// 	} catch (error) {
		// 		logger.error('Error during auto-summarization:', error);
		// 	}
		// }

		// Handle summarize command
		if (message.body.toLowerCase().startsWith('!summarize')) {
			try {
				// Parse command to check for message count
				const commandParts = message.body.trim().split(/\s+/);
				// Default to 100 messages if no number specified
				let messageCount = 100;

				// If there's a second part and it's a number, use it as the message count
				if (commandParts.length > 1 && !isNaN(commandParts[1])) {
					messageCount = parseInt(commandParts[1]);
					// Ensure reasonable limits
					if (messageCount <= 0) messageCount = 1;
					if (messageCount > 1000) messageCount = 1000; // Set a reasonable upper limit
				}

				// Get the chat where this message was sent
				const chat = await message.getChat();
				logger.info(`Summarize command received in chat: ${chat.name || 'Unknown'} (${chat.id._serialized})`);

				// Send acknowledgement with the actual count
				await message.reply(`Generating summary of the last ${messageCount} messages... This might take a moment.`);

				// Fetch specified number of messages from the chat
				const chatMessages = await chat.fetchMessages({ limit: messageCount });
				logger.info(`Retrieved ${chatMessages.length} messages for summarization`);

				// Format messages for summarization
				const formattedMessages = chatMessages.map(msg => formatMessage(msg));

				// Generate summary
				logger.info('Generating summary with LMStudio...');
				const summary = await summarizeWithLLM(formattedMessages);

				// Reply with the summary
				await message.reply(`*Chat Summary of ${chatMessages.length} messages*\n\n${summary}`);
				logger.info('Summary sent to chat');

			} catch (error) {
				logger.error('Error processing summarize command:', error);
				await message.reply('Sorry, I encountered an error while generating the summary. Please try again later.');
			}
		}
	});
}

module.exports = { setupEvents };