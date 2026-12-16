const express = require("express");
const multer = require("multer");
const sharp = require("sharp");
const Recipe = require("../../models/recipe/Recipe");
const { uploadToB2 } = require("../../utils/b2Utils");

const router = express.Router();

const upload = multer({ storage: multer.memoryStorage() });

// GET all recipes
router.get("/", async (req, res) => {
  try {
    const recipes = await Recipe.find().sort({ name: 1 });
    res.json(recipes);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST seed â€” only runs if collection is empty
router.post("/seed", async (req, res) => {
  try {
    const count = await Recipe.countDocuments();
    if (count > 0) return res.json({ message: "Already seeded", count });
    const inserted = await Recipe.insertMany(req.body);
    res.json({ message: "Seeded", count: inserted.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST create new recipe
router.post("/", async (req, res) => {
  try {
    const recipe = await Recipe.create(req.body);
    res.status(201).json(recipe);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT update recipe
router.put("/:id", async (req, res) => {
  try {
    const recipe = await Recipe.findByIdAndUpdate(req.params.id, req.body, {
      new: true,
    });
    if (!recipe) return res.status(404).json({ error: "Recipe not found" });
    res.json(recipe);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST upload image
router.post("/upload-image", (req, res) => {
  upload.single("image")(req, res, async (err) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });
    try {
      // Shrink phone photos (often 3-5 MB) to a web-sized WebP (~100-200 KB)
      // so they load fast. .rotate() applies EXIF orientation before it's stripped.
      const optimized = await sharp(req.file.buffer)
        .rotate()
        .resize({ width: 1200, height: 1200, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 78 })
        .toBuffer();
      const baseName = req.file.originalname.replace(/\.[^.]+$/, "").replace(/[^\w-]+/g, "-");
      const url = await uploadToB2(optimized, `recipe-images/${Date.now()}-${baseName}.webp`, "image/webp");
      res.json({ url });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
});

module.exports = router;

