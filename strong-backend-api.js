// server.js
const express = require('express');
const cors = require('cors');
const { MongoClient, ObjectId } = require('mongodb');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.text({ limit: '10mb' }));

// MongoDB connection
let db;
const mongoClient = new MongoClient(process.env.MONGODB_URI);

async function connectDB() {
  try {
    await mongoClient.connect();
    db = mongoClient.db('strong_workouts');
    console.log('Connected to MongoDB');
  } catch (error) {
    console.error('MongoDB connection error:', error);
    process.exit(1);
  }
}

// Simple API key authentication middleware
const authenticate = (req, res, next) => {
  const apiKey = req.headers['x-api-key'];
  
  if (!apiKey || apiKey !== process.env.API_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  
  next();
};

// Parse Strong export format
function parseStrongExport(text) {
  const lines = text.split('\n');
  const parsed = [];
  let currentWorkout = null;
  let currentExercise = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    
    // Parse workout title and date
    if (line && !line.startsWith('Set ') && !line.startsWith('https://') && lines[i + 1]?.match(/\w+day,/)) {
      currentWorkout = {
        name: line,
        date: lines[i + 1].trim(),
        exercises: [],
        importedAt: new Date()
      };
      i++; // skip the date line
      continue;
    }

    // Parse exercise name
    if (line && !line.startsWith('Set ') && !line.startsWith('https://') && currentWorkout && lines[i + 1]?.startsWith('Set ')) {
      currentExercise = {
        name: line,
        sets: []
      };
      currentWorkout.exercises.push(currentExercise);
      continue;
    }

    // Parse sets
    if (line.startsWith('Set ') && currentExercise) {
      const setMatch = line.match(/Set (\d+): (.+)/);
      if (setMatch) {
        const setData = setMatch[2];
        let parsedSet = { setNumber: parseInt(setMatch[1]) };
        
        // Weight × Reps format
        const weightRepsMatch = setData.match(/(\d+(?:\.\d+)?)\s*lb\s*×\s*(\d+)/);
        if (weightRepsMatch) {
          parsedSet.weight = parseFloat(weightRepsMatch[1]);
          parsedSet.reps = parseInt(weightRepsMatch[2]);
          parsedSet.volume = parsedSet.weight * parsedSet.reps;
          parsedSet.type = 'weight_reps';
        }
        
        // Reps only format
        const repsMatch = setData.match(/(\d+)\s*reps?/);
        if (repsMatch && !weightRepsMatch) {
          parsedSet.reps = parseInt(repsMatch[1]);
          parsedSet.weight = 0;
          parsedSet.volume = 0;
          parsedSet.type = 'reps_only';
        }
        
        // Time format
        const timeMatch = setData.match(/(\d+):(\d+)/);
        if (timeMatch) {
          parsedSet.minutes = parseInt(timeMatch[1]);
          parsedSet.seconds = parseInt(timeMatch[2]);
          parsedSet.totalSeconds = parsedSet.minutes * 60 + parsedSet.seconds;
          parsedSet.type = 'time';
        }
        
        currentExercise.sets.push(parsedSet);
      }
    }

    // End of workout
    if (line.startsWith('https://') && currentWorkout) {
      currentWorkout.strongUrl = line;
      parsed.push(currentWorkout);
      currentWorkout = null;
      currentExercise = null;
    }
  }

  // Add last workout if exists
  if (currentWorkout) {
    parsed.push(currentWorkout);
  }

  return parsed;
}

// Routes

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date() });
});

// Import workout from iOS Shortcut
app.post('/api/workouts/import', authenticate, async (req, res) => {
  try {
    // Handle both JSON and plain text
    const workoutText = typeof req.body === 'string' ? req.body : req.body.workoutText;
    
    if (!workoutText) {
      return res.status(400).json({ error: 'No workout data provided' });
    }

    const parsed = parseStrongExport(workoutText);
    
    if (parsed.length === 0) {
      return res.status(400).json({ error: 'Could not parse workout data' });
    }

    // Insert into MongoDB
    const result = await db.collection('workouts').insertMany(parsed);
    
    res.json({
      success: true,
      count: parsed.length,
      insertedIds: result.insertedIds,
      workouts: parsed.map(w => ({ name: w.name, date: w.date }))
    });
  } catch (error) {
    console.error('Import error:', error);
    res.status(500).json({ error: 'Failed to import workouts', details: error.message });
  }
});

// Get all workouts
app.get('/api/workouts', authenticate, async (req, res) => {
  try {
    const workouts = await db.collection('workouts')
      .find({})
      .sort({ date: 1 })
      .toArray();
    
    res.json({ workouts, count: workouts.length });
  } catch (error) {
    console.error('Fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch workouts' });
  }
});

// Get workouts by date range
app.get('/api/workouts/range', authenticate, async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    
    const query = {};
    if (startDate || endDate) {
      query.date = {};
      if (startDate) query.date.$gte = startDate;
      if (endDate) query.date.$lte = endDate;
    }
    
    const workouts = await db.collection('workouts')
      .find(query)
      .sort({ date: 1 })
      .toArray();
    
    res.json({ workouts, count: workouts.length });
  } catch (error) {
    console.error('Range fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch workouts' });
  }
});

// Get exercises summary
app.get('/api/exercises', authenticate, async (req, res) => {
  try {
    const workouts = await db.collection('workouts').find({}).toArray();
    
    const exercises = {};
    workouts.forEach(workout => {
      workout.exercises.forEach(exercise => {
        if (!exercises[exercise.name]) {
          exercises[exercise.name] = {
            name: exercise.name,
            totalSessions: 0,
            totalSets: 0,
            totalVolume: 0,
            maxWeight: 0,
            firstSeen: workout.date,
            lastSeen: workout.date
          };
        }
        
        exercises[exercise.name].totalSessions++;
        exercises[exercise.name].totalSets += exercise.sets.length;
        exercises[exercise.name].lastSeen = workout.date;
        
        exercise.sets.forEach(set => {
          if (set.volume) exercises[exercise.name].totalVolume += set.volume;
          if (set.weight && set.weight > exercises[exercise.name].maxWeight) {
            exercises[exercise.name].maxWeight = set.weight;
          }
        });
      });
    });
    
    res.json({ exercises: Object.values(exercises) });
  } catch (error) {
    console.error('Exercise summary error:', error);
    res.status(500).json({ error: 'Failed to fetch exercise summary' });
  }
});

// Get specific exercise history
app.get('/api/exercises/:name', authenticate, async (req, res) => {
  try {
    const exerciseName = decodeURIComponent(req.params.name);
    
    const workouts = await db.collection('workouts')
      .find({ 'exercises.name': exerciseName })
      .sort({ date: 1 })
      .toArray();
    
    const sessions = workouts.map(workout => {
      const exercise = workout.exercises.find(e => e.name === exerciseName);
      return {
        date: workout.date,
        workoutName: workout.name,
        sets: exercise.sets
      };
    });
    
    res.json({ exerciseName, sessions, count: sessions.length });
  } catch (error) {
    console.error('Exercise history error:', error);
    res.status(500).json({ error: 'Failed to fetch exercise history' });
  }
});

// Delete a workout
app.delete('/api/workouts/:id', authenticate, async (req, res) => {
  try {
    const result = await db.collection('workouts').deleteOne({
      _id: new ObjectId(req.params.id)
    });
    
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: 'Workout not found' });
    }
    
    res.json({ success: true, deletedCount: result.deletedCount });
  } catch (error) {
    console.error('Delete error:', error);
    res.status(500).json({ error: 'Failed to delete workout' });
  }
});

// Start server
connectDB().then(() => {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
});

// Graceful shutdown
process.on('SIGINT', async () => {
  await mongoClient.close();
  process.exit(0);
});