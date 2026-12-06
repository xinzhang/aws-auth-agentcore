/**
 * Minimal Teams streaming helper.
 *
 * Official UX is documented for Teams SDK streaming activities
 * (informative updates, then chunked content, then a final signal).
 * The underlying protocol is streamId / streamType / streamSequence on
 * the activity. If your installed @microsoft/agents-hosting version
 * already exposes a first-party writer, prefer that and delete this file.
 *
 * Constraints (https://learn.microsoft.com/en-us/microsoftteams/platform/bots/streaming-ux):
 * - one open stream per conversation
 * - 10 minute wall clock from the first chunk
 * - not supported for proactive messages
 * - informative text <= 1000 characters
 */
import { TurnContext } from '@microsoft/agents-hosting'
import { randomUUID } from 'node:crypto'

type StreamType = 'informative' | 'streaming' | 'final'

export class TeamsStream {
  private readonly streamId = randomUUID()
  private sequence = 0
  private started = false
  private closed = false
  private assembled = ''

  constructor(private readonly context: TurnContext) {}

  async informative(text: string): Promise<void> {
    if (this.closed) return
    const clipped = text.slice(0, 1000)
    await this.emit('informative', clipped, false)
  }

  async append(text: string): Promise<void> {
    if (this.closed || !text) return
    this.started = true
    this.assembled += text
    await this.emit('streaming', this.assembled, false)
  }

  async end(extraText?: string): Promise<void> {
    if (this.closed) return
    if (extraText) this.assembled += extraText
    await this.emit('final', this.assembled || extraText || '…', true)
    this.closed = true
  }

  private async emit(streamType: StreamType, text: string, isFinal: boolean): Promise<void> {
    this.sequence += 1
    // Channel-specific payload; Teams ignores unknown fields on other channels.
    const activity = {
      type: isFinal || this.started ? 'message' : 'typing',
      text,
      channelData: {
        streamId: this.streamId,
        streamType,
        streamSequence: this.sequence,
      },
    }
    await this.context.sendActivity(activity as never)
  }
}
