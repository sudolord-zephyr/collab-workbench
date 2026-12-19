from PIL import Image, ImageDraw, ImageFont
import os

S = 256
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# 背景：圆角方块 + 竖向渐变（深蓝 -> 亮蓝）
top = (31, 111, 235)
bot = (11, 61, 145)
grad = Image.new("RGB", (1, S))
for y in range(S):
    t = y / (S - 1)
    grad.putpixel((0, y), (
        int(top[0] + (bot[0] - top[0]) * t),
        int(top[1] + (bot[1] - top[1]) * t),
        int(top[2] + (bot[2] - top[2]) * t),
    ))
grad = grad.resize((S, S))
mask = Image.new("L", (S, S), 0)
md = ImageDraw.Draw(mask)
md.rounded_rectangle([8, 8, S - 8, S - 8], radius=52, fill=255)
img.paste(grad, (0, 0), mask)

# 顶部高光
hi = Image.new("RGBA", (S, S), (0, 0, 0, 0))
hd = ImageDraw.Draw(hi)
hd.rounded_rectangle([8, 8, S - 8, S // 2], radius=52, fill=(255, 255, 255, 26))
img.alpha_composite(hi, (0, 0))

font_path = r"C:\Windows\Fonts\msyhbd.ttc"
if not os.path.exists(font_path):
    font_path = r"C:\Windows\Fonts\msyh.ttc"

def center_text(text, size, cy, fill=(255, 255, 255, 255)):
    f = ImageFont.truetype(font_path, size)
    box = d.textbbox((0, 0), text, font=f)
    w = box[2] - box[0]
    h = box[3] - box[1]
    d.text(((S - w) / 2 - box[0], cy - h / 2 - box[1]), text, font=f, fill=fill)

center_text("数模", 108, 122)
center_text("WORKBENCH v1", 26, 205, (200, 220, 255, 235))

# 多尺寸 ico
sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
out = os.path.join("tools", "pack", "icon.ico")
img.save(out, format="ICO", sizes=sizes)
img.save(os.path.join("tools", "pack", "icon.png"))
print("ok", out, os.path.getsize(out), "bytes")
