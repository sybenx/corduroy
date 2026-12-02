package cc.aaro.corduroy.data

import android.content.Context
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Index
import androidx.room.Insert
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.Transaction
import cc.aaro.corduroy.core.Fix

/** Every fix, kept until the server answers 200 for the batch that carried it. */
@Entity(tableName = "points", indices = [Index("batchId"), Index("t")])
data class PointRow(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val t: Long,
    val lat: Double,
    val lon: Double,
    val alt: Double?,
    val p: Double?,
    val spd: Double?,
    val acc: Double?,
    /** Set when the row joins a batch; the same id is reused on every retry. */
    val batchId: String? = null,
) {
    fun fix() = Fix(t, lat, lon, alt, spd, acc, p)

    companion object {
        fun of(f: Fix) = PointRow(t = f.t, lat = f.lat, lon = f.lon, alt = f.alt, p = f.p, spd = f.spd, acc = f.acc)
    }
}

/** A tracker state event waiting for the server. The JSON is the contract's EventIn. */
@Entity(tableName = "events")
data class EventRow(
    @PrimaryKey val id: String,
    val t: Long,
    val json: String,
)

@Dao
interface TrackDao {
    @Insert
    fun insertPoint(p: PointRow)

    @Query("SELECT COUNT(*) FROM points")
    fun pointCount(): Int

    @Query("SELECT DISTINCT batchId FROM points WHERE batchId IS NOT NULL")
    fun openBatches(): List<String>

    @Query("SELECT * FROM points WHERE batchId = :batchId ORDER BY t")
    fun batch(batchId: String): List<PointRow>

    @Query("SELECT id FROM points WHERE batchId IS NULL ORDER BY t LIMIT :limit")
    fun unbatchedIds(limit: Int): List<Long>

    @Query("UPDATE points SET batchId = :batchId WHERE id IN (:ids)")
    fun assign(batchId: String, ids: List<Long>)

    @Query("DELETE FROM points WHERE batchId = :batchId")
    fun deleteBatch(batchId: String)

    @Transaction
    fun newBatch(batchId: String, limit: Int): Int {
        val ids = unbatchedIds(limit)
        if (ids.isNotEmpty()) ids.chunked(900).forEach { assign(batchId, it) }
        return ids.size
    }

    @Insert
    fun insertEvent(e: EventRow)

    @Query("SELECT * FROM events ORDER BY t LIMIT :limit")
    fun events(limit: Int): List<EventRow>

    @Query("DELETE FROM events WHERE id IN (:ids)")
    fun deleteEvents(ids: List<String>)

    @Query("SELECT COUNT(*) FROM events")
    fun eventCount(): Int
}

@Database(entities = [PointRow::class, EventRow::class], version = 1, exportSchema = false)
abstract class TrackDb : RoomDatabase() {
    abstract fun dao(): TrackDao

    companion object {
        @Volatile private var db: TrackDb? = null

        fun get(context: Context): TrackDb = db ?: synchronized(this) {
            db ?: Room.databaseBuilder(context.applicationContext, TrackDb::class.java, "track.db")
                .build().also { db = it }
        }
    }
}
