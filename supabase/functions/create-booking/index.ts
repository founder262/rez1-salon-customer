// @ts-nocheck
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const {
      userId,
      salonId,
      bookingDate,
      bookingTime,
      status,
      paymentMethod,
      paymentStatus,
      totalAmount,
      subtotal,
      offerDiscount,
      platformFee,
      gstAmount,
      personCount,
      durationMinutes,
      services,
      razorpayPaymentId,
      customerName,
      serviceNames,
      slotTimeLabel,
      pendingBookingId,
    } = await req.json()

    if (!userId || !salonId || !bookingDate || !bookingTime) {
      return new Response(
        JSON.stringify({ success: false, error: 'Missing required booking fields' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 }
      )
    }

    // Use service role to bypass RLS
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL'),
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
    )

    // Authenticate caller if token provided
    const authHeader = req.headers.get('Authorization')
    if (authHeader) {
      const token = authHeader.replace('Bearer ', '')
      const { data: { user } } = await supabaseAdmin.auth.getUser(token)
      if (user && user.id !== userId) {
        return new Response(
          JSON.stringify({ success: false, error: 'Unauthorized: Caller identity does not match booking customer.' }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 403 }
        )
      }
    }

    // Sanitize status & paymentStatus: clients cannot self-mark as paid or completed
    const safePaymentStatus = (paymentStatus === 'paid' || paymentStatus === 'completed') ? 'pending' : (paymentStatus || 'pending')
    const safeStatus = (status === 'completed' || status === 'confirmed')
      ? (paymentMethod === 'razorpay' ? 'pending_payment' : 'upcoming')
      : (status || (paymentMethod === 'razorpay' ? 'pending_payment' : 'upcoming'))

    // 0.5 Enforce minimum 30-minute advance booking lead time (IST +05:30)
    const getSlotUtcMs = (dStr: string, tStr: string): number | null => {
      if (!dStr || !tStr) return null
      const raw = tStr.trim().toUpperCase()
      let h = 0, m = 0
      const ampmMatch = raw.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/)
      if (ampmMatch) {
        h = parseInt(ampmMatch[1], 10)
        m = parseInt(ampmMatch[2], 10)
        if (ampmMatch[3] === 'PM' && h < 12) h += 12
        if (ampmMatch[3] === 'AM' && h === 12) h = 0
      } else {
        const parts = raw.split(':')
        if (parts.length < 2) return null
        h = parseInt(parts[0], 10)
        m = parseInt(parts[1], 10)
        if (isNaN(h) || isNaN(m)) return null
      }
      const ms = new Date(`${dStr}T${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:00+05:30`).getTime()
      return isNaN(ms) ? null : ms
    }
    const slotUtcMs = getSlotUtcMs(bookingDate, bookingTime)
    if (slotUtcMs !== null && (slotUtcMs - Date.now()) < 30 * 60 * 1000) {
      return new Response(
        JSON.stringify({ success: false, error: 'Slots must be booked at least 30 minutes before the appointment time.' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 }
      )
    }

    // 1. Ensure customer record exists (upsert so it's idempotent)
    if (customerName) {
      const { data: authUser } = await supabaseAdmin.auth.admin.getUserById(userId)
      if (authUser?.user) {
        await supabaseAdmin.from('customers').upsert({
          id: userId,
          full_name: customerName,
          email: authUser.user.email || '',
          phone: authUser.user.user_metadata?.phone || '',
        }, { onConflict: 'id' })
      }
    }

    // 1.5 Prevent duplicate bookings (check if an active confirmed booking already exists for this slot)
    const { data: existingBookings, error: checkError } = await supabaseAdmin
      .from('bookings')
      .select('id')
      .eq('customer_id', userId)
      .eq('salon_id', salonId)
      .eq('booking_date', bookingDate)
      .eq('booking_time', bookingTime)
      .not('status', 'in', '("cancelled","rejected","pending_payment")')
      .limit(1)

    if (checkError) {
      console.error('Booking check error:', checkError)
    }

    if (existingBookings && existingBookings.length > 0) {
      return new Response(
        JSON.stringify({ success: false, error: 'You have already booked this slot. Please check your bookings.' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 }
      )
    }

    // 1.7 Prevent Over-booking (Slot Capacity Check)
    const { data: salonData } = await supabaseAdmin.from('salons').select('total_seats').eq('id', salonId).single();
    if (salonData) {
      const { data: slotBookings } = await supabaseAdmin
        .from('bookings')
        .select('person_count, payment_status, payment_method')
        .eq('salon_id', salonId)
        .eq('booking_date', bookingDate)
        .eq('booking_time', bookingTime)
        .not('status', 'in', '("cancelled","rejected","pending_payment")')
        .not('payment_status', 'in', '("failed")');
      
      const currentBookedSeats = (slotBookings || []).reduce((acc: number, curr: any) => {
        if (curr.payment_method === 'razorpay' && curr.payment_status === 'pending') return acc;
        return acc + (curr.person_count || 1);
      }, 0);
      if (currentBookedSeats + (personCount || 1) > (salonData.total_seats || 4)) {
        return new Response(
          JSON.stringify({ success: false, error: 'Sorry, this slot no longer has enough available seats. Please choose another time.' }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 }
        )
      }
    }

    // 1.9 Price & Service validation
    const numPeople = Math.max(1, Number(personCount) || 1)
    let validatedSubtotal = Number(subtotal) || 0

    const serviceIds = Array.isArray(services) ? services.map((s: any) => s.id).filter(Boolean) : []
    if (serviceIds.length > 0) {
      const { data: dbServices } = await supabaseAdmin
        .from('services')
        .select('id, price, name')
        .in('id', serviceIds)
        .eq('salon_id', salonId)
      
      if (dbServices && dbServices.length > 0) {
        const dbPriceMap = new Map(dbServices.map((s: any) => [s.id, Number(s.price) || 0]))
        const catalogSubtotal = services.reduce((sum: number, s: any) => {
          const p = dbPriceMap.has(s.id) ? dbPriceMap.get(s.id)! : (Number(s.price) || 0)
          return sum + p
        }, 0) * numPeople

        // If client submitted subtotal significantly below catalog price, enforce catalog price
        if (validatedSubtotal < catalogSubtotal * 0.9) {
          validatedSubtotal = catalogSubtotal
        }
      }
    }

    const { data: cfg } = await supabaseAdmin.from('platform_config').select('booking_fee').maybeSingle()
    const verifiedPlatformFee = cfg?.booking_fee != null ? Number(cfg.booking_fee) : (platformFee != null ? Number(platformFee) : 25)
    const safeTotalAmount = Math.max(0, Number(totalAmount) || 0)

    // 2. Insert or reuse existing pending booking for this user/slot (or pendingBookingId reschedule) to prevent duplicates
    let booking: any = null
    let existingPending: any = null

    if (pendingBookingId) {
      const { data: byId } = await supabaseAdmin
        .from('bookings')
        .select('id')
        .eq('id', pendingBookingId)
        .eq('customer_id', userId)
        .eq('status', 'pending_payment')
        .maybeSingle()
      existingPending = byId
    }

    if (!existingPending) {
      const { data: bySlot } = await supabaseAdmin
        .from('bookings')
        .select('id')
        .eq('customer_id', userId)
        .eq('salon_id', salonId)
        .eq('booking_date', bookingDate)
        .eq('booking_time', bookingTime)
        .eq('status', 'pending_payment')
        .maybeSingle()
      existingPending = bySlot
    }

    if (existingPending) {
      const { data: updatedBooking, error: updateError } = await supabaseAdmin
        .from('bookings')
        .update({
          salon_id: salonId,
          booking_date: bookingDate,
          booking_time: bookingTime,
          payment_method: paymentMethod,
          payment_status: safePaymentStatus,
          total_amount: safeTotalAmount,
          subtotal: validatedSubtotal,
          offer_discount: Number(offerDiscount) || 0,
          platform_fee: verifiedPlatformFee,
          gst_amount: Number(gstAmount) || 0,
          person_count: numPeople,
          duration_minutes: Number(durationMinutes) || 30,
          services: services,
          razorpay_payment_id: razorpayPaymentId || null,
          updated_at: new Date().toISOString()
        })
        .eq('id', existingPending.id)
        .select()
        .single()

      if (updateError) {
        console.error('Booking update error:', updateError)
        return new Response(
          JSON.stringify({ success: false, error: updateError.message }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 500 }
        )
      }
      booking = updatedBooking
    } else {
      const { data: newBooking, error: bookingError } = await supabaseAdmin
        .from('bookings')
        .insert({
          customer_id: userId,
          salon_id: salonId,
          booking_date: bookingDate,
          booking_time: bookingTime,
          status: safeStatus,
          payment_method: paymentMethod,
          payment_status: safePaymentStatus,
          total_amount: safeTotalAmount,
          subtotal: validatedSubtotal,
          offer_discount: Number(offerDiscount) || 0,
          platform_fee: verifiedPlatformFee,
          gst_amount: Number(gstAmount) || 0,
          person_count: numPeople,
          duration_minutes: Number(durationMinutes) || 30,
          services: services,
          razorpay_payment_id: razorpayPaymentId || null,
        })
        .select()
        .single()

      if (bookingError) {
        console.error('Booking insert error:', bookingError)
        return new Response(
          JSON.stringify({ success: false, error: bookingError.message }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 500 }
        )
      }
      booking = newBooking
    }

    // 3. Insert owner booking alert ONLY after payment is confirmed (not during pending Razorpay checkout)
    // For Razorpay: the alert is sent by verify-razorpay-payment after signature check
    // For UPI/cash (non-pending): fire immediately
    if (safePaymentStatus !== 'pending' && safeStatus !== 'pending_payment') {
      const { data: salonOwner } = await supabaseAdmin
        .from('salons')
        .select('owner_id')
        .eq('id', salonId)
        .single()

      if (salonOwner?.owner_id) {
        const { error: alertErr } = await supabaseAdmin.from('owner_booking_alerts').insert({
          owner_id: salonOwner.owner_id,
          salon_id: salonId,
          booking_id: booking.id,
          customer_name: customerName || 'Customer',
          service_summary: serviceNames || 'Service',
          booking_time: slotTimeLabel || bookingTime,
          is_read: false,
        })
        if (alertErr) {
          console.error('owner_booking_alerts insert error:', alertErr.message)
        }
      }
    }

    return new Response(
      JSON.stringify({ success: true, data: booking }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 }
    )

  } catch (err) {
    console.error('Create Booking Error:', err)
    return new Response(
      JSON.stringify({ success: false, error: err instanceof Error ? err.message : String(err) }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 500 }
    )
  }
})
