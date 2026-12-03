# Omni 同域 RS256 SSO 鉴权与子应用接入指南

- **归档日期**：2026-12-03
- **适用范围**：挂载在 `*.izpje.com` 根域下的 HTTPS 同域子系统

---

## 1. 架构升级要点

1. **RS256 非对称公钥验签**：
   - Omni 门户仅在服务端持有 RSA 私钥（`JWT_PRIVATE_KEY`）用于签发 JWT；
   - 对外公开标准公钥端点：`GET /.well-known/jwks.json`（JWKS）和 `GET /api/sso/public-key`（SPKI PEM）；
   - 子应用仅使用公钥验签，彻底消除以往 HS256 对称密钥一旦在某个子系统泄露即可伪造全网身份的风险。
2. **OA Ticket 隔离至 Host-Only Cookie**：
   - 致远 OA 单点登出所需原始 `ticket` 从共享的 `.izpje.com` JWT 中剥离；
   - 单独签发在 **未指定 `Domain` 的 Host-Only HttpOnly Cookie** `omni_oa_ticket` 中（`aud: 'omni-slo'`），仅 `omni.izpje.com` 自身可见，兄弟子域完全无法读取或截获。
3. **应用级 SSO 开关（`ssoEnabled`，默认关闭）与 `aud` 白名单**：
   - 管理后台编辑/新建应用时可勾选 **“允许用户通过 Omni 访问该应用时携带 SSO Cookie”**；
   - 用户点击已开启 SSO 的应用时，门户经由 `/api/sso/launch?appId=<id>` 实时校验 RBAC 权限、刷新写入包含最新 `aud` 白名单的 RS256 `token` Cookie 并 302 跳转至目标应用；
   - 子应用验签时必须同时校验 `issuer === 'omni'` 与 `audience === <本应用 Key>`。

---

## 2. 服务端密钥生成与部署配置

1. **生成 RSA-2048 密钥对**：
   ```bash
   pnpm exec tsx scripts/generate_jwt_keys.ts
   ```
   将输出的 `JWT_PRIVATE_KEY` 与 `JWT_PUBLIC_KEY` 写入 `.env`（或生产环境密钥管理配置）。

2. **同步数据库表结构**：
   ```bash
   pnpm exec prisma db push
   pnpm exec prisma generate
   ```

3. **清理废弃配置**：
   - 原 `SHARED_JWT_SECRET` 已不再使用，可在确认全量切换后从 `.env` 移除。

---

## 3. JWT Payload 字段说明

共享 Cookie `token`（`Domain=.izpje.com`，`HttpOnly`，`SameSite=Lax`，`Secure`）解码后的 Payload 示例：

```json
{
  "sub": "zhangsan",
  "loginName": "zhangsan",
  "name": "张三",
  "deptId": "dept-1001",
  "deptName": "数字化建设部",
  "roles": ["operator"],
  "iss": "omni",
  "aud": ["omni", "CarbonPlatform"],
  "iat": 1796260000,
  "exp": 1796288800
}
```

- `aud` 中包含 `"omni"` 以及**当前用户有权限访问且后台开启了 `ssoEnabled`** 的所有应用 `key`。
- 子应用验签时只需传入自己的 `OMNI_APP_KEY`（例如 `"CarbonPlatform"`）作为期望 `audience`。

---

## 4. 子应用侧如何接收与使用 Cookie

### 4.1 Next.js 子应用（推荐直接复用模板）

直接复制 [child-app-middleware-template.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/docs/child-app-middleware-template.ts) 为子应用的 `proxy.ts`（Next.js 16+）或 `middleware.ts`（Next.js 12-15），配置 `OMNI_APP_KEY` 即可自动完成验签并向页面/API 注入 `x-user-id`、`x-user-name`、`x-user-dept-id`、`x-user-dept-name`、`x-user-roles` 请求头。

### 4.2 Node.js / Express 子应用

```ts
import { createRemoteJWKSet, jwtVerify } from 'jose';

const jwks = createRemoteJWKSet(new URL('https://omni.izpje.com/.well-known/jwks.json'));

export async function ssoAuthMiddleware(req, res, next) {
  const token = req.cookies?.token;
  if (!token) return res.redirect('https://omni.izpje.com');

  try {
    const { payload } = await jwtVerify(token, jwks, {
      algorithms: ['RS256'],
      issuer: 'omni',
      audience: process.env.OMNI_APP_KEY,
    });
    req.user = {
      loginName: payload.loginName,
      name: payload.name,
      deptId: payload.deptId,
      deptName: payload.deptName,
      roles: payload.roles || [],
    };
    next();
  } catch {
    return res.redirect('https://omni.izpje.com');
  }
}
```

### 4.3 Python (FastAPI) 子应用

```python
import jwt
from jwt import PyJWKClient
from fastapi import Request, HTTPException

jwks_client = PyJWKClient("https://omni.izpje.com/.well-known/jwks.json")

def get_current_user(request: Request):
    token = request.cookies.get("token")
    if not token:
        raise HTTPException(status_code=401, detail="Missing SSO cookie")
    signing_key = jwks_client.get_signing_key_from_jwt(token)
    return jwt.decode(
        token,
        signing_key.key,
        algorithms=["RS256"],
        issuer="omni",
        audience="YourAppKey",
    )
```

### 4.4 Java (Spring Boot) 子应用

- 若使用 Spring Security Resource Server，可直接配置：
  - `spring.security.oauth2.resourceserver.jwt.jwk-set-uri=https://omni.izpje.com/.well-known/jwks.json`
  - 自定义 `BearerTokenResolver` 从 Cookie `token` 中读取 JWT，并校验 `iss=omni` 与 `aud` 包含本应用 Key。
- 若使用 `jjwt` / `nimbus-jose-jwt`，通过 `https://omni.izpje.com/api/sso/public-key` 获取 PEM 公钥（或 JWKS）进行 RS256 验签。

### 4.5 前后端分离 SPA 注意事项

- 由于 `token` 设置了 **`HttpOnly: true`**，浏览器前端 JavaScript（`document.cookie`）无法直接读取该 Cookie，也**不应尝试读取后拼入 `Authorization` 头**。
- 当浏览器从同根域前端（如 `https://app.izpje.com`）请求同域或兄弟子域后端（如 `https://api.app.izpje.com`）时：
  1. 前端请求需开启凭证携带：`fetch(url, { credentials: 'include' })`（Axios 设置 `withCredentials: true`）；
  2. 后端跨域响应头不可使用 `*`，必须显式配置 `Access-Control-Allow-Origin: https://app.izpje.com` 与 `Access-Control-Allow-Credentials: true`。
