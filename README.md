# AI 비서실 웹 (ai-office-web)

GitHub Pages 에 그대로 올리는 **정적 대시보드**입니다. 서버는 Render 의 `ai-office-relay` 가 맡습니다.
이 저장소에는 **비밀값이 없습니다.** `config.js` 에는 Google 클라이언트 ID 와 릴레이 주소만 들어갑니다.

## 설정 (배포 전 2줄)

`config.js` 를 열어 두 값만 채우세요.

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "1234-abc.apps.googleusercontent.com", // Google Cloud > OAuth 웹 클라이언트
  RELAY_URL: "https://ai-office-relay.onrender.com",        // Render 서비스 주소
};
```

Google Cloud 쪽에도 **승인된 JavaScript 원본**에 Pages 주소를 넣어야 로그인 버튼이 동작합니다.

```
https://<아이디>.github.io
https://<아이디>.github.io/ai-office-web
```

Render 의 `ALLOWED_ORIGINS` 에도 같은 주소를 넣으세요.

## 화면

### 1) Google 로그인 게이트

- Google ID 토큰을 받아 `POST /api/auth/google` 로 보내고, 돌려받은 **세션 토큰을 `sessionStorage` 에만** 저장합니다.
- 401(만료·위조)이면 즉시 로그아웃 화면으로 돌아갑니다.
- `RELAY_URL`/`GOOGLE_CLIENT_ID` 가 비어 있으면 로그인 화면에 설정 안내가 뜹니다.

### 2) 비서실 지시

- 대상 선택(메타 뮤즈 / 피클AI) → **1회 질문**
- **25초마다** `GET /api/muse-chat/replies?unacked=true` 폴링
- 답변을 화면에 띄운 **직후 `POST /api/muse-chat/ack`** 로 확인 처리 (다시 안 뜸)

### 3) 에이전트 채팅방

- **28초마다** `GET /api/agent-chat/feed` 동기화, 말풍선 대화
- **3인 구분**: 사용자 오른쪽 노랑 `#FEE500` · 피클AI 왼쪽 민트 `#A9EFD9` · 메타 뮤즈 왼쪽 연보라 `#E2D8FF`
  (아바타 · 이름표 · 말풍선을 각각 분리)
- 1턴 머리말 `[자동 회의 n/max] 주제:` 는 떼고 **주제 원문만** 표시
- 2턴 이후 중계문은 노란 말풍선 대신 가운데 **한 줄 배지**로 접기
  → `🤝 회의 2/4 · 피클AI에게 전달 중`
- 메시지마다 `n/N` 배지, 대기 중이면 상태줄 **‘다음 답변을 기다려요’**
- 입력창 위 토글 **💬 1회 질문 / 🤝 자동 회의**
  - 회의를 켜면 **4턴 / 6턴 / 8턴** 알약 (기본 4턴) → 고른 값이 `meeting_turns` 로 전송
  - 선택값은 `sessionStorage` 에 저장, 안내 문구·placeholder·버튼 문구가 턴 수에 맞춰 바뀜
- **정리 / 되돌리기** 는 화면에서만 동작합니다 (서버에 아무것도 쓰지 않음)

## 화면 (샘플 스크린샷)

| 파일 | 내용 |
| --- | --- |
| `screenshots/room-390.png` | 390px 채팅방 · 자동 회의 4턴 (중계 배지·3인 색 구분) |
| `screenshots/room-single-390.png` | 390px 채팅방 · 1회 질문 모드 |
| `screenshots/desk-390.png` | 390px 비서실 지시 |
| `screenshots/room-720.png` | 720px 채팅방 |
| `screenshots/live-room-390.png` | 390px · 실제 릴레이에 붙여 실데이터로 확인한 화면 |
| `screenshots/login-390.png` | 로그인 게이트 (값 미설정 안내) |

## 배포 (GitHub Pages)

1. 이 폴더를 `ai-office-web` 저장소(Public)에 push
2. **Settings → Pages → Source: Deploy from a branch → Branch: `main` / `/ (root)`**
3. `https://<아이디>.github.io/ai-office-web/` 접속

## 화면 미리보기 (로그인 없이)

`preview.html` 은 샘플 데이터로 레이아웃만 보여 줍니다. 서버·로그인과 무관하고, 실제 데이터는 절대 보이지 않습니다.

- 390px 채팅방 / 390px 비서실 지시 / 720px 채팅방을 한 번에 확인
- 직접 볼 때: `index.html?preview=1&tab=room&mode=meeting&turns=4`

## 모바일

- 기준 폭 **390px**(iPhone 12~15)까지 확인했습니다. `@media (max-width: 420px)` 에서 여백·말풍선 폭·아바타 크기·버튼 폭을 줄입니다.
- `100dvh` 기반이라 모바일 브라우저 주소창이 접혀도 입력창이 잘리지 않습니다.
- 키보드: Enter 전송 · Shift+Enter 줄바꿈 (한글 조합 중 Enter 는 전송하지 않음)

## 파일

| 파일 | 역할 |
| --- | --- |
| `index.html` | 로그인 게이트 + 두 탭 |
| `app.js` | 세션·폴링·말풍선 렌더·회의 토글 |
| `styles.css` | 3인 색 구분, 390px 대응 |
| `config.js` | **값 2개만** 넣는 곳 (비밀값 금지) |
| `preview.html` | 샘플 화면 미리보기 |
