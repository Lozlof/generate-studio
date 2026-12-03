const escape = (value: string) => value.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);

export function loginPage(next: string, message?: string) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="theme-color" content="#141519" />
    <meta name="robots" content="noindex" />
    <title>Sign in · Generate Studio</title>
    <link rel="stylesheet" href="/login.css" />
  </head>
  <body>
    <main>
      <form class="card" method="post" action="/login">
        <div class="wordmark"><span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i></span><span>Generate Studio</span></div>
        <label for="password">Enter the password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" required autofocus />
        <input type="hidden" name="next" value="${escape(next)}" />
        ${message ? `<p class="message" role="alert">${escape(message)}</p>` : ''}
        <button type="submit">Sign in</button>
      </form>
    </main>
  </body>
</html>
`;
}

export const loginStyles = `:root {
  color-scheme: dark;
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  color: #f2f1f6;
  background: #141519;
}
* { box-sizing: border-box; }
body { margin: 0; min-width: 300px; }
main { min-height: 100vh; display: grid; place-items: center; padding: 24px 16px; }
.card { width: min(380px, 100%); display: grid; gap: 14px; padding: 26px; border: 1px solid #34343d; border-radius: 13px; background: #202126; }
.wordmark { display: flex; align-items: center; gap: 12px; margin-bottom: 8px; font-weight: 720; letter-spacing: -.02em; }
.brand-mark { width: 27px; height: 27px; display: flex; gap: 3px; align-items: flex-end; justify-content: center; padding-bottom: 5px; border-radius: 7px; background: #c6b6ff; }
.brand-mark i { width: 3px; border-radius: 3px; background: #251c42; }
.brand-mark i:nth-child(1) { height: 8px; }
.brand-mark i:nth-child(2) { height: 14px; }
.brand-mark i:nth-child(3) { height: 11px; }
label { font-size: 14px; font-weight: 650; }
input { width: 100%; padding: 11px 12px; font: inherit; font-size: 16px; color: inherit; background: #17181e; border: 1px solid #42424e; border-radius: 8px; }
button { min-height: 44px; font: inherit; font-size: 14px; font-weight: 650; color: #211738; background: #c6b6ff; border: 0; border-radius: 7px; cursor: pointer; }
button:hover { background: #d7ccff; }
input:focus-visible, button:focus-visible { outline: 2px solid #c6b6ff; outline-offset: 3px; }
.message { margin: 0; border: 1px solid #5e4b36; border-radius: 7px; background: #2e271e; color: #f0d097; padding: 8px 10px; font-size: 13px; line-height: 1.45; }
`;
