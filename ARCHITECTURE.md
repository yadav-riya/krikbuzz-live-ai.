# Krikbuzz Live - Architecture

## 1. Technology Stack

- Frontend: HTML, CSS and JavaScript
- Backend: Node.js 18+
- Real-time communication: WebSocket
- Storage: JSON and append-only JSONL files
- AI: Groq / OpenAI-compatible LLM
- Testing: Node.js built-in test runner

## 2. Architecture Diagram

```mermaid
flowchart TD
    A[Browser Client] --> B[Node.js HTTP API]
    A <--> C[WebSocket Hub]
    B --> D[Authentication and Authorization]
    B --> E[Match Logic]
    F[Ball Simulator] --> E
    E --> G[Persistent File Storage]
    E --> C
    E --> H[AI Commentary]
    H --> I[LLM API]
    H --> C
    B --> J[Match Q&A]
    B --> K[Chat Moderation]
    J --> G
    J --> I
    K --> I
    B --> G
```

## 3. Project Structure

- server.js: HTTP API and WebSocket server
- lib/match.js: Cricket simulation and scoring
- lib/llm.js: LLM integration
- lib/ai-commentary.js: AI commentary generation
- lib/moderation.js: Chat moderation
- lib/qa.js: Grounded match Q&A
- public/app.js: Frontend application logic
- public/index.html: User interface
- public/style.css: Responsive styling
- data/: Persistent application data
- test/: Automated tests
- scripts/: Load testing utilities

## 4. Logical Data Model

| Entity | Main information |
|---|---|
| Users | ID, name, email, password hash, role |
| Balls | Sequence, innings, over, runs, wickets, players |
| Predictions | User, innings, over, bucket, points |
| Chat | User, message, timestamp |
| Commentary | Ball sequence, commentary text |
| Leaderboard | User, accumulated prediction points |

The ball and commentary logs use append-only storage.
Users, chat and predictions use JSON storage.
Leaderboard scores are derived from prediction results.

## 5. Real-Time Communication

The simulator generates a delivery every 2500 ms by default.
Each delivery receives an increasing sequence number.

Clients reconnect using their last received sequence number.
Missed deliveries are replayed in order before live delivery resumes.

## 6. AI Architecture

### Commentary

The server immediately broadcasts grounded fallback commentary.
An optional LLM generates a short commentary line asynchronously.
Invalid or unavailable model responses leave the fallback unchanged.

### Ask the Match

The LLM selects a supported data tool.
The server validates the selected tool and computes the answer
from recorded match data rather than trusting generated statistics.

### Moderation

Rule-based moderation is always enabled.
Optional LLM moderation provides an additional classification layer.

## 7. Security

- Bearer token authentication
- Server-side fan and admin authorization
- Chat and authentication rate limiting
- Server-side environment variables for secrets
- API keys excluded from version control
- Production token-signing secret required

## 8. Technical Trade-offs

| Decision | Benefit | Limitation |
|---|---|---|
| Native Node.js | Simple setup | More custom server logic |
| File-based storage | Easy local deployment | Limited horizontal scaling |
| WebSocket | Real-time delivery | Persistent connection overhead |
| Single process | Simple architecture | Single point of failure |
| AI fallback | Works without API access | Less natural commentary |
| Data-backed Q&A | Reduces invented statistics | Limited question coverage |

## 9. Scaling to 100,000 Fans

The first bottleneck is the single-process WebSocket fan-out.
In-memory ball history also grows with match duration.

Recommended improvements:

- Redis pub/sub for distributed event delivery
- PostgreSQL for persistent shared storage
- Multiple WebSocket server instances
- Load balancing
- Bounded in-memory history
- Monitoring and connection backpressure

These are proposed production improvements, not implemented features.

## 10. Testing

The latest local automated test run reported:

- Total tests: 38
- Passed: 38
- Failed: 0

Live LLM verification, browser testing and production deployment
require separate validation.
