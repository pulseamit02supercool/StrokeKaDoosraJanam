# Setting up the HTML mail merge

The HTML mail merge needs two free outside services. Your current Supabase project is not touched.

| Service | What it holds |
|---|---|
| A second Supabase account | HTML campaigns, their emails, and the list of your pictures |
| Cloudflare R2 | The pictures and GIFs themselves |

Never put the keys below in the code, in GitHub, or in a chat. They go only in Render.

## 1. Supabase

1. Create a free project in the new Supabase account.
2. Open **SQL Editor**, paste all of `render-server/sql/html-mail-merge.sql`, and run it.
3. Copy the project URL (`https://….supabase.co`) from the **Connect** window.
4. Open **Settings > API Keys** and copy a **secret** key (`sb_secret_…`). Do not use the publishable one: it cannot read these tables.

## 2. Cloudflare R2

1. In the Cloudflare dashboard open **R2 object storage** and turn it on. Cloudflare asks for a payment method even for the free tier.
2. Create a bucket, for example `stroke-pictures`.
3. Give the bucket a public address, in its **Settings**:
   - **For real campaigns:** under **Custom Domains** select **Add** and enter an address such as `img.yourdomain.com`. The domain has to be in the same Cloudflare account.
   - **For testing only:** under **Public Development URL** select **Enable**. Cloudflare limits how fast this address answers, so do not send a large campaign with it.
4. Back on the R2 page, select **Manage** next to **API Tokens** and create a token with **Object Read & Write** for this bucket only. Copy the **Access Key ID** and **Secret Access Key** straight away, because the secret is shown once.
5. Copy your account ID. It is the first part of the S3 address, `https://ACCOUNT_ID.r2.cloudflarestorage.com`.

Pictures keep the address they were uploaded with. If you switch from the testing address to your own domain, upload them again before a real send.

## 3. Render

Add these under your service's **Environment** and deploy:

| Name | Value |
|---|---|
| `HTML_SUPABASE_URL` | Project URL from step 1 |
| `HTML_SUPABASE_KEY` | Secret key from step 1 |
| `R2_ACCOUNT_ID` | Cloudflare account ID |
| `R2_ACCESS_KEY_ID` | Access Key ID |
| `R2_SECRET_ACCESS_KEY` | Secret Access Key |
| `R2_BUCKET` | Bucket name, such as `stroke-pictures` |
| `R2_PUBLIC_URL` | Public address of the bucket, starting with `https://` |

The yellow notice on the **HTML mail merge** page disappears once both services are connected.

## 4. Before the first real campaign

1. Upload the pictures, then use **Send a test to myself**.
2. Open the test in Gmail on a computer, an iPhone and an Android phone, in light and dark mode.
3. Launch to a CSV with two or three of your own addresses.
4. Then send to the full list.

## Good to know

- Sent HTML is cleared after one day to save space. The send log stays for seven days, like regular campaigns, so download it in that time if you want to send replies later.
- Deleting a picture removes it from emails already sent.
- Keep the first GIF under 500 KB and the whole mailer around 1 MB so it loads quickly.

## Try it without any accounts

```
cd render-server
npm install
npm run demo
```

Open the link it prints. No email is really sent: each one is saved as an `.eml` file on your computer.
