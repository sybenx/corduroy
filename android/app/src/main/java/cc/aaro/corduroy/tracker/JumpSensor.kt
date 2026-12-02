package cc.aaro.corduroy.tracker

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.SystemClock
import cc.aaro.corduroy.core.JumpDetector
import cc.aaro.corduroy.core.JumpParams

/**
 * Accelerometer at about 50 Hz while Riding, feeding [JumpDetector]. Samples
 * are batched by the sensor hub (up to 1 s) so the CPU wakes less. Nothing raw
 * is kept: only the jump's takeoff time and airtime come out.
 */
class JumpSensor(
    context: Context,
    params: () -> JumpParams,
    private val onJump: (takeoffMs: Long, airtimeMs: Long) -> Unit,
) : SensorEventListener {
    private val sm = context.getSystemService(Context.SENSOR_SERVICE) as SensorManager
    private val accel: Sensor? = sm.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
    private val detector = JumpDetector(params) { t, air -> onJump(t, air) }
    private var on = false

    fun start() {
        if (on || accel == null) return
        detector.reset()
        on = sm.registerListener(this, accel, 20_000, 1_000_000)
    }

    fun stop() {
        if (!on) return
        sm.unregisterListener(this)
        on = false
    }

    override fun onSensorChanged(e: SensorEvent) {
        // Sensor timestamps run on the elapsed-realtime clock; turn them into wall time.
        val wall = System.currentTimeMillis() - (SystemClock.elapsedRealtimeNanos() - e.timestamp) / 1_000_000
        detector.onSample(wall, e.values[0], e.values[1], e.values[2])
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
}
